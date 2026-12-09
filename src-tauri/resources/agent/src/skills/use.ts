import fs from 'node:fs';
import { parseFrontmatter, type ResourceLoader } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import type { SdkExtension, SdkExtensionApi } from '../sdk/adapter.ts';

export const USE_SKILL = 'use_skill';
const OWNER = 'enki-skill-catalog';
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_BYTES = 64 * 1024;
type Skills = ReturnType<ResourceLoader['getSkills']>['skills'];

export function isCatalogSkillTool(pi: Pick<SdkExtensionApi, 'getAllTools'>, name: string): boolean {
  if (name !== USE_SKILL) return false;
  const matches = pi.getAllTools().filter(tool => tool.name === name);
  return matches.length === 1 && [OWNER, `<inline:${OWNER}>`].includes(matches[0].sourceInfo?.path);
}

export function readCatalogSkill(skills: Skills, name: string) {
  if (name.length > 64 || !SLUG.test(name)) throw new Error('Укажите точное имя навыка из каталога, не путь.');
  const skill = skills.find(item => item.name === name && !item.disableModelInvocation);
  if (!skill) throw new Error('Навык недоступен для автоматического подключения в этом чате.');
  const before = fs.lstatSync(skill.filePath);
  if (!before.isFile() || before.size > MAX_BYTES) throw new Error('Файл навыка должен быть обычным файлом до 64 КиБ.');
  const fd = fs.openSync(skill.filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  let text: string;
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.ino !== before.ino || opened.dev !== before.dev) throw new Error('Файл навыка изменился при открытии.');
    const buffer = Buffer.alloc(MAX_BYTES + 1);
    let size = 0;
    while (size < buffer.length) {
      const read = fs.readSync(fd, buffer, size, buffer.length - size, null);
      if (!read) break;
      size += read;
    }
    if (size > MAX_BYTES) throw new Error('Файл навыка превышает 64 КиБ.');
    text = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, size));
  } finally { fs.closeSync(fd); }
  const { frontmatter, body } = parseFrontmatter<Record<string, unknown>>(text);
  if (frontmatter.name !== name || typeof frontmatter.description !== 'string' || !frontmatter.description.trim() || !body.trim() || frontmatter['disable-model-invocation'] === true)
    throw new Error('Навык изменён или не содержит пригодных инструкций. Обновите каталог после проверки файла.');
  const title = typeof frontmatter.title === 'string' ? frontmatter.title.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]+/g, ' ').trim().slice(0, 80) : '';
  return { name, title: title || name, text: `Навык: ${name}\nПути из инструкции разрешаются относительно ${skill.baseDir}.\n\n${body.trim()}` };
}

export function catalogSkillExtension(skills: () => Skills): SdkExtension {
  return { name: OWNER, factory: pi => {
    pi.registerTool({
      name: USE_SKILL, label: 'Подключить навык',
      description: 'Загрузи инструкции одного подходящего навыка из доступного каталога по точному имени. Не вызывай для простых вопросов и случайных совпадений слов. Не повторяй загрузку того же навыка в одном запросе.',
      parameters: Type.Object({ name: Type.String({ minLength: 1, maxLength: 64 }) }, { additionalProperties: false }),
      async execute(_id, { name }) {
        const skill = readCatalogSkill(skills(), name);
        return { content: [{ type: 'text' as const, text: skill.text }], details: { enkiSkill: { name: skill.name, title: skill.title } } };
      },
    });
  } };
}
