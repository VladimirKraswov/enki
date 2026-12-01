// The shared agent modules are not read from disk at run time: they are compiled
// into the application with include_str! (src-tauri/src/capabilities.rs) and written
// out next to each other. A module that imports a sibling nobody embedded therefore
// works in the repository and fails only in the shipped app — so the import graph is
// checked against the embedded list here, at review time.
import fs from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";

const SHARED = path.resolve("src-tauri/resources/shared");
const CAPABILITIES = path.resolve("src-tauri/src/capabilities.rs");

const embedded = (source: string) =>
  new Set([...source.matchAll(/include_str!\("\.\.\/resources\/shared\/([^"]+)"\)/g)].map((match) => match[1]));

const imports = (source: string) =>
  [...source.matchAll(/from\s+["']\.\/([^"']+)["']/g)].map((match) => match[1]);

it("every sibling an agent module imports is embedded in the application", async () => {
  const embeddedFiles = embedded(await fs.readFile(CAPABILITIES, "utf8"));
  expect(embeddedFiles.size).toBeGreaterThan(10);
  const missing: string[] = [];
  for (const entry of await fs.readdir(SHARED)) {
    if (!entry.endsWith(".mjs")) continue;
    const source = await fs.readFile(path.join(SHARED, entry), "utf8");
    for (const target of imports(source)) {
      if (!embeddedFiles.has(target)) missing.push(`${entry} -> ${target}`);
      const exists = await fs.stat(path.join(SHARED, target)).then(() => true, () => false);
      if (!exists) missing.push(`${entry} -> ${target} (файла нет)`);
    }
  }
  expect(missing, "добавьте модуль в capabilities.rs: " + missing.join(", ")).toEqual([]);
});

it("nothing embeds a shared file that no longer exists", async () => {
  const embeddedFiles = [...embedded(await fs.readFile(CAPABILITIES, "utf8"))];
  const missing: string[] = [];
  for (const name of embeddedFiles) {
    const exists = await fs.stat(path.join(SHARED, name)).then(() => true, () => false);
    if (!exists) missing.push(name);
  }
  expect(missing, "capabilities.rs ссылается на удалённые файлы: " + missing.join(", ")).toEqual([]);
});
