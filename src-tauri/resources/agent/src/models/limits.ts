// Which context/output limits the owner actually declared in models.json.
//
// The pinned SDK fills 128_000 / 16_384 for a model without `contextWindow` /
// `maxTokens` (provider-composer.js). Those numbers are a fallback, not a
// vendor fact: a Codex-class model is several times larger, so compaction that
// trusts the fallback starts far too early. The UI may only call a limit a
// model property when the owner declared it.
import fs from "node:fs";

export interface DeclaredLimit { context: boolean; output: boolean }
/** provider → model id → what the file states explicitly. */
export type DeclaredLimits = ReadonlyMap<string, ReadonlyMap<string, DeclaredLimit>>;

const MAX_BYTES = 1024 * 1024;
const EMPTY: DeclaredLimits = new Map();

function positive(value: unknown): boolean {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/** Tolerant read: an unreadable or malformed file declares nothing. It never
 * throws and never logs file content, which can hold literal credentials. */
export function declaredLimits(file: string): DeclaredLimits {
  let text: string;
  try {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size > MAX_BYTES) return EMPTY;
    text = fs.readFileSync(file, "utf8");
  } catch { return EMPTY; }
  let value: unknown;
  try { value = JSON.parse(text); } catch { return EMPTY; }
  const providers = (value as { providers?: unknown } | null)?.providers;
  if (!providers || typeof providers !== "object" || Array.isArray(providers)) return EMPTY;
  const result = new Map<string, ReadonlyMap<string, DeclaredLimit>>();
  for (const [provider, entry] of Object.entries(providers as Record<string, unknown>)) {
    const models = (entry as { models?: unknown } | null)?.models;
    if (!Array.isArray(models)) continue;
    const declared = new Map<string, DeclaredLimit>();
    for (const model of models) {
      if (!model || typeof model !== "object") continue;
      const id = (model as { id?: unknown }).id;
      if (typeof id !== "string" || !id) continue;
      declared.set(id, { context: positive((model as { contextWindow?: unknown }).contextWindow),
        output: positive((model as { maxTokens?: unknown }).maxTokens) });
    }
    if (declared.size) result.set(provider, declared);
  }
  return result;
}

/** Provider present in the owner file but this model states nothing. */
export function limitProvenance(limits: DeclaredLimits, provider: string, model: string): DeclaredLimit | undefined {
  const declared = limits.get(provider);
  if (!declared) return undefined;
  return declared.get(model) ?? { context: false, output: false };
}
