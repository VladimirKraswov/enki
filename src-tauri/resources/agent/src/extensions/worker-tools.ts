import fs from 'node:fs';
import path from 'node:path';
import { Type } from 'typebox';
import type { Runtime } from '../core/runtime.ts';
import type { SdkExtension } from '../sdk/adapter.ts';
import { decide } from '../interaction/access.ts';
import { fileAt, type Snapshot } from './worker-files.ts';

/** No package extensions, delegation, shell, MCP or unrestricted SDK files. */
export function workerTools(h: Runtime, child: string, dir: string): SdkExtension | undefined {
  const key = h.db.get('SELECT value FROM meta WHERE key=?', 'worker-child:' + child)?.value;
  if (typeof key !== 'string') return;
  let calls = 0;
  const load = (name: string, writing: boolean) => {
    const l = JSON.parse(String(h.db.get('SELECT value FROM meta WHERE key=?', key)?.value)) as {
      child: string;
      tree: Snapshot;
      applied?: string[];
      owner: string;
    };
    if (
      l.child !== child ||
      l.applied ||
      l.tree.dir !== dir ||
      fs.realpathSync(dir) !== dir ||
      !h.catalog.get(l.owner)
    )
      throw Error('Снимок недоступен.');
    if (!Object.hasOwn(l.tree.base, name)) throw Error('Файл вне поручения.');
    const parent = h.catalog.get(l.owner)!;
    if (
      parent.archived ||
      fs.realpathSync(parent.directory) !== l.tree.root ||
      decide({
        cwd: l.tree.root,
        tool: writing ? 'write' : 'read',
        input: { path: fileAt(l.tree.root, name) },
        rules: h.catalog.toolRules(l.owner, parent.directory),
        grants: [],
        fallback: h.settings().defaultPolicy,
      }).decision !== 'allow'
    )
      throw Error('Права родительского чата изменились.');
    return l.tree;
  };
  return {
    name: 'enki-worker-files',
    factory: (pi) => {
      pi.on('tool_call', (event) => {
        if (++calls > 80) return { block: true, terminate: true, reason: 'Исчерпан бюджет вызовов воркера.' };
        if (event.toolName !== 'worker_file')
          return { block: true, terminate: true, reason: 'Воркерам разрешён только worker_file.' };
      });
      pi.on('before_agent_start', () => {
        pi.setActiveTools(['worker_file']);
      });
      pi.registerTool({
        name: 'worker_file',
        label: 'Файлы воркера',
        description:
          'Read a manifest file by relative path, or replace its entire UTF-8 content by supplying content. Read offset and limit are characters.',
        parameters: Type.Object(
          {
            path: Type.String({ maxLength: 500 }),
            content: Type.Optional(Type.String({ maxLength: 500000 })),
            offset: Type.Optional(Type.Integer({ minimum: 0 })),
            limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50000 })),
          },
          { additionalProperties: false },
        ),
        async execute(_call, input, signal) {
          signal?.throwIfAborted();
          const s = load(input.path, input.content !== undefined);
          const dest = fileAt(dir, input.path);
          let text: string;
          if (input.content !== undefined) {
            if (!s.write.includes(input.path)) throw Error('Файл только для чтения.');
            fs.mkdirSync(path.dirname(dest), { recursive: true });
            fs.writeFileSync(dest, input.content, { mode: 0o600 });
            text = 'Сохранено в изолированной копии.';
          } else {
            const start = input.offset ?? 0;
            text = fs.readFileSync(dest, 'utf8').slice(start, start + (input.limit ?? 32000));
          }
          return { content: [{ type: 'text', text }], details: { path: input.path } };
        },
      });
    },
  };
}
