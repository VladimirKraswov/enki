import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const MAX_BYTES = 1024 * 1024;

type Issue = "invalid" | "conflict" | "unavailable";
export class OwnerModelsError extends Error {
  constructor(readonly issue: Issue, message: string) { super(message); }
}

function unavailable(): OwnerModelsError {
  return new OwnerModelsError("unavailable", "Не удалось прочитать или сохранить настройки моделей. Проверьте доступ к локальному профилю Enki.");
}
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Read the owner file only, not a symlink to a different application's profile. */
export function readOwnerModels(file: string): string {
  try {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return "";
    if (!stat.isFile()) throw new OwnerModelsError("conflict", "models.json в профиле Enki должен быть обычным файлом, а не ссылкой или каталогом. Настройки не изменены.");
    if (stat.size > MAX_BYTES) throw unavailable();
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    try {
      const opened = fs.fstatSync(fd);
      if (!opened.isFile() || opened.ino !== stat.ino || opened.dev !== stat.dev || opened.size > MAX_BYTES) throw unavailable();
      // Bound the read even if an external editor grows the file after fstat.
      const bytes = Buffer.allocUnsafe(Math.min(opened.size + 1, MAX_BYTES + 1));
      let size = 0;
      while (size < bytes.length) {
        const count = fs.readSync(fd, bytes, size, bytes.length - size, null);
        if (count === 0) break;
        size += count;
      }
      if (size !== opened.size) throw unavailable();
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, size));
    } finally { fs.closeSync(fd); }
  } catch (error) {
    if (error instanceof OwnerModelsError) throw error;
    throw unavailable();
  }
}

function privateWrite(file: string, content: string): void {
  const fd = fs.openSync(file, "wx", 0o600);
  try {
    fs.writeFileSync(fd, content, "utf8");
    fs.fsyncSync(fd);
  } catch (error) {
    fs.closeSync(fd);
    fs.rmSync(file, { force: true });
    throw error;
  }
  fs.closeSync(fd);
}

/** Synchronous compare / backup / replace under the runtime's idle fence. Never
 * log content or parse errors: models.json can contain literal credentials. */
export function saveOwnerModels(file: string, expected: unknown, content: unknown): string {
  const current = readOwnerModels(file);
  if (typeof expected !== "string" || expected !== current)
    throw new OwnerModelsError("conflict", "Настройки моделей изменились на диске. Обновите и повторите.");
  const invalid = () => new OwnerModelsError("invalid", "models.json должен быть JSON-объектом с каталогом providers. У каждого провайдера models — массив, если это поле задано.");
  if (typeof content !== "string" || Buffer.byteLength(content, "utf8") > MAX_BYTES || Buffer.from(content, "utf8").toString("utf8") !== content) throw invalid();
  let parsed: unknown;
  try { parsed = JSON.parse(content); } catch { throw invalid(); }
  if (!record(parsed) || !record(parsed.providers) || Object.values(parsed.providers).some(provider =>
    !record(provider) || (provider.models !== undefined && !Array.isArray(provider.models)))) throw invalid();
  if (content === current) return current;

  const id = randomUUID();
  const temporary = path.join(path.dirname(file), `.models-${id}.tmp`);
  try {
    privateWrite(temporary, content);
    if (readOwnerModels(file) !== current)
      throw new OwnerModelsError("conflict", "Настройки моделей изменились на диске. Обновите и повторите.");
    if (current) privateWrite(`${file}.backup-${Date.now()}-${id}`, current);
    if (readOwnerModels(file) !== current)
      throw new OwnerModelsError("conflict", "Настройки моделей изменились на диске. Обновите и повторите.");
    fs.renameSync(temporary, file);
    return content;
  } catch (error) {
    if (error instanceof OwnerModelsError) throw error;
    throw unavailable();
  } finally {
    try { fs.rmSync(temporary, { force: true }); } catch { /* preserve the primary outcome */ }
  }
}
