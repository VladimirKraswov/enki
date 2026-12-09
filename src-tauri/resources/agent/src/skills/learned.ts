// A skill the agent learned from a successful task. It is a TEXT artefact
// (SKILL.md with frontmatter), not executable code: a stronger model writes the
// method once, and a weaker one gets it ready-made in later sessions.
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

export interface LearnedSkillInput { name: string; description: string; content: string }

export function saveLearnedSkill(root: string, input: LearnedSkillInput): { path: string; name: string } {
  const name = input.name.trim().toLowerCase().replace(/[\s_]+/g, "-");
  if (name.length < 3 || name.length > 50 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name))
    throw new Error("Имя навыка: строчные латинские буквы, цифры и дефисы (например, release-check).");
  const description = input.description.trim().replace(/\s+/g, " ").slice(0, 300);
  const content = input.content.trim();
  if (!description) throw new Error("Укажите, когда навык полезен.");
  if (!content || content.length > 8000) throw new Error("Содержимое навыка: до 8000 символов, без секретов.");
  const directory = path.join(root, name);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  if (fs.lstatSync(root).isSymbolicLink()) throw Error("Каталог навыка не должен быть ссылкой.");
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, "SKILL.md");
  // YAML: a plain scalar containing ": " (or " #") stops being a scalar and the
  // whole skill is silently dropped from the catalogue. A double-quoted scalar
  // keeps any description intact — this is also how a JSON string is encoded.
  const body = `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n\n${content}\n`;
  if (fs.lstatSync(directory).isSymbolicLink()) throw Error("Каталог навыка не должен быть ссылкой.");
  // Publish only complete bytes, without replacing an existing owner's revision.
  const temp = path.join(directory, `.${randomUUID()}.tmp`);
  fs.writeFileSync(temp, body, { mode: 0o600, flag: 'wx' });
  try {
    try { fs.linkSync(temp, file); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.size !== Buffer.byteLength(body) || fs.readFileSync(file, 'utf8') !== body)
        throw Error("Одноимённый навык уже существует: он не изменён. Сначала сравните версии и подготовьте кандидата.");
    }
  } finally { fs.unlinkSync(temp); }
  return { path: file, name };
}
