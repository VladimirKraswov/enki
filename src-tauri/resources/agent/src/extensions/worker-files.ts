import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { findGit } from '../platform/git.ts';

export type Snapshot = {
  root: string;
  dir: string;
  git: boolean;
  base: Record<string, string | null>;
  write: string[];
};
const digest = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const run = promisify(execFile);
const maxSize = 2 * 1024 * 1024;
// Explicit manifest, not a recursive project upload. No parent .git, hooks,
// filters, indexes, remotes, hard links or credentials in the worker tree.
export function fileAt(root: string, name: string) {
  const parts = name.split('/');
  if (
    !name ||
    name.length > 500 ||
    parts.some(
      (s) =>
        !s ||
        s.startsWith('.') ||
        s.endsWith('.') ||
        s.trim() !== s ||
        /[\\:\x00-\x1f]/.test(s) ||
        /^(?:node_modules|target|dist|credentials?|secrets?|id_rsa|id_ed25519|auth\.json|(?:con|prn|aux|nul|com\d|lpt\d)(?:\..*)?)$|\.(?:pem|key|p12|pfx|env|sqlite|keystore)$/i.test(
          s,
        ),
    )
  )
    throw Error('Недопустимый путь воркера: ' + name);
  let file = root;
  for (const part of parts) {
    file = path.join(file, part);
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (st && (st.isSymbolicLink() || (!st.isDirectory() && (!st.isFile() || st.nlink !== 1))))
      throw Error('Ссылки и специальные файлы запрещены.');
  }
  return file;
}
function bytes(root: string, name: string) {
  const file = fileAt(root, name),
    stat = fs.statSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.size > maxSize) throw Error('Нужен текстовый файл до 2 МБ: ' + name);
  const data = fs.readFileSync(file);
  if (data.includes(0) || !Buffer.from(data.toString()).equals(data)) throw Error('Только текст UTF-8: ' + name);
  return data;
}
function hash(root: string, name: string) {
  const b = bytes(root, name);
  return b ? digest(b) : null;
}
async function git(cwd: string, args: string[], signal?: AbortSignal) {
  const bin = findGit();
  if (!bin) throw Error('Для изоляции Git-проекта нужен Git.');
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^GIT_/i.test(k)) delete env[k];
  Object.assign(env, {
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
  });
  return (
    await run(
      bin,
      [
        '-c',
        'core.hooksPath=disabled-hooks',
        '-c',
        'core.autocrlf=false',
        '-c',
        'user.name=Enki',
        '-c',
        'user.email=worker@invalid',
        ...args,
      ],
      { cwd, env, signal, timeout: 30000, maxBuffer: 1024 * 1024 },
    )
  ).stdout;
}
export async function snapshot(
  data: string,
  project: string,
  files: string[],
  write: string[],
  signal?: AbortSignal,
): Promise<Snapshot> {
  const root = fs.realpathSync(project),
    names = [...new Set([...files, ...write])];
  if (names.length > 128 || new Set(names.map((s) => s.normalize().toLowerCase())).size !== names.length)
    throw Error('Не более 128 уникальных файлов без совпадений регистра.');
  const base: Snapshot['base'] = Object.create(null);
  let size = 0;
  const workspace = path.join(fs.realpathSync(data), 'worker-trees', randomUUID());
  const dir = path.join(workspace, 'work');
  const repo = fs.existsSync(path.join(root, '.git'));
  const seed = repo ? path.join(workspace, 'seed') : dir;
  fs.mkdirSync(seed, { recursive: true, mode: 0o700 });
  try {
    for (const name of names) {
      signal?.throwIfAborted();
      const b = bytes(root, name);
      base[name] = b ? digest(b) : null;
      if (!b) {
        if (!write.includes(name)) throw Error('Нет исходного файла: ' + name);
        continue;
      }
      if ((size += b.length) > 16 * 1024 * 1024) throw Error('Снимок превышает 16 МБ. Сузьте задачу.');
      const dest = fileAt(seed, name);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, b, { flag: 'wx', mode: 0o600 });
    }
    if (repo) {
      await git(seed, ['init', '-q', '--template='], signal);
      await git(seed, ['add', '-f', '--', '.'], signal);
      await git(seed, ['commit', '--allow-empty', '-qm', 'Worker baseline'], signal);
      await git(seed, ['worktree', 'add', '-q', '-b', 'worker', dir, 'HEAD'], signal);
    }
    for (const name of names) if (hash(dir, name) !== base[name]) throw Error('Снимок не совпадает с оригиналом.');
    return { root, dir, git: repo, base, write };
  } catch (e) {
    fs.rmSync(workspace, { recursive: true, force: true });
    throw e;
  }
}
export function changes(s: Snapshot) {
  return s.write
    .filter((n) => hash(s.dir, n) !== s.base[n])
    .map((name) => ({ name, conflict: hash(s.root, name) !== s.base[name], sha256: hash(s.dir, name) }));
}
export async function review(s: Snapshot) {
  const files = changes(s);
  const diff = s.git ? await git(s.dir, ['diff', '--no-ext-diff', 'HEAD', '--']) : '';
  const additions = files
    .filter((f) => !s.git || s.base[f.name] === null)
    .map((f) => `${f.name}:\n${bytes(s.dir, f.name)?.toString()}`)
    .join('\n');
  const full = diff + '\n' + additions;
  return {
    files,
    digest: digest(Buffer.from(JSON.stringify(files))),
    diff: full.slice(0, 24000),
    truncated: full.length > 24000,
    directory: s.dir,
  };
}
// No stash, checkout, git add or commit in the owner's repository. Check
// the entire manifest before the first write. Keep staged state untouched.
export function integrate(s: Snapshot, approved: string) {
  const files = changes(s);
  if (Object.keys(s.base).some((name) => hash(s.root, name) !== s.base[name]))
    throw Error('Изменились исходные файлы воркера. Нужен новый снимок.');
  if (
    !files.length ||
    files.some((f) => f.conflict || !f.sha256) ||
    digest(Buffer.from(JSON.stringify(files))) !== approved
  )
    throw Error('Нет изменений, конфликт или результат изменился. Повторите review.');
  const pending = files.map(({ name, sha256 }) => {
    const data = bytes(s.dir, name)!;
    if (digest(data) !== sha256) throw Error('Результат изменился.');
    return { name, sha256, data, old: bytes(s.root, name) };
  });
  const done: typeof pending = [];
  try {
    for (const f of pending) {
      const dest = fileAt(s.root, f.name);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      const tmp = dest + '.enki-' + randomUUID();
      try {
        fs.writeFileSync(tmp, f.data, {
          flag: 'wx',
          mode: fs.statSync(dest, { throwIfNoEntry: false })?.mode ?? 0o644,
        });
        if (hash(s.root, f.name) !== s.base[f.name]) throw Error('Файл изменился: ' + f.name);
        if (f.old) fs.renameSync(tmp, dest);
        else fs.linkSync(tmp, dest);
        done.push(f);
      } finally {
        fs.rmSync(tmp, { force: true });
      }
    }
  } catch (error) {
    for (const f of done.reverse())
      if (hash(s.root, f.name) === f.sha256) {
        const dest = fileAt(s.root, f.name);
        if (f.old) fs.writeFileSync(dest, f.old);
        else fs.unlinkSync(dest);
      }
    throw error;
  }
  return files.map((f) => f.name);
}
