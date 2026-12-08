import fs from "node:fs";
import path from "node:path";
import os from "node:os";

/** Remote project creation has no caller-supplied paths or implicit reuse. */
export function newRemoteProject(name: unknown, root = path.join(os.homedir(), "enki-projects")): string {
  const leaf = typeof name === "string" ? name.normalize("NFC").trim() : "";
  if (!leaf || leaf.length > 120 || /[<>:"/\\|?*\p{C}]|\.$/u.test(leaf) || leaf === "." || leaf === ".."
      || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(leaf))
    throw new Error("Укажите имя нового проекта без пути и специальных символов.");
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(root).isDirectory()) throw new Error("Корень новых проектов не является обычной папкой.");
  const directory = path.join(fs.realpathSync(root), leaf);
  try { fs.mkdirSync(directory, { mode: 0o700 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST")
      throw new Error("Проект с таким именем уже существует. Старые проект и чат не использованы.");
    throw error;
  }
  return directory;
}
