// The SDK owns the active JSONL. Seal a byte-exact generation before replacing
// it. Keep every entry if there is no summary; only inspection pixels may
// be replaced by notices in the active copy of a proven linear transcript.
import {frameNotice,inspectionTool} from '../policy/inspection-frame.ts';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { SESSION_LAYOUT } from '../platform/paths.ts';
import { syncOwnedDirectory, syncOwnedFile } from '../platform/owned-sync.ts';
import { readHeaderLine, ROTATE_BYTES } from './tail-scan.ts';
import type { SdkEntry } from '../sdk/adapter.ts';
import { entriesPage, emitsMessage } from '../sdk/history.ts';

export { ROTATE_BYTES };
export const RESET_NOTICE = 'Контекст сброшен по запросу пользователя. Прежняя переписка сохранена в чате и не передаётся модели.';
const MAX_LINE = 12 * 1024 * 1024,
  PAGE_BYTES = 16 * 1024 * 1024;
const unsafe = () =>
  new Error(
    'Большая история: повреждена запись или нарушена цепочка. Оригинал сохранён; требуется проверка истории.',
  );
interface Link {
  shard: string;
  name: string;
  end: number;
}
interface Header {
  type: 'session';
  version: number;
  id: string;
  cwd: string;
  enkiArchive?: Link;
  enkiInactive?: string[];
}
function parse<T>(line: string): T {
  try {
    return JSON.parse(line) as T;
  } catch {
    throw unsafe();
  }
}
function headerOf(file: string): Header {
  const h = parse<Header>(readHeaderLine(file) ?? 'null');
  if (h?.type !== 'session' || h.version !== 3 || typeof h.id !== 'string' || typeof h.cwd !== 'string')
    throw unsafe();
  return h;
}

// Byte offsets, not UTF-16 indices. Keep at most one partial record, even for a
// corrupt file with no newline. Reverse access is used for older history pages.
export function* records(file: string, reverse = false, boundary?: number) {
  if (!fs.lstatSync(file).isFile()) throw unsafe();
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const st = fs.fstatSync(fd),
      end = boundary ?? st.size;
    if (!st.isFile() || !Number.isSafeInteger(end) || end < 0 || end > st.size) throw unsafe();
    let at = reverse ? end : 0,
      carry: Buffer = Buffer.alloc(0);
    while (reverse ? at > 0 : at < end) {
      const length = Math.min(512 * 1024, reverse ? at : end - at),
        pos = reverse ? at - length : at;
      const block = Buffer.allocUnsafe(length);
      for (let i = 0; i < length;) {
        const n = fs.readSync(fd, block, i, length - i, pos + i);
        if (!n) throw unsafe();
        i += n;
      }
      const bytes = reverse ? Buffer.concat([block, carry]) : Buffer.concat([carry, block]);
      const base = reverse ? pos : pos - carry.length;
      let start = 0,
        stop = bytes.length;
      while (start < stop) {
        const lf = reverse ? bytes.lastIndexOf(10, stop - 1) : bytes.indexOf(10, start);
        if (lf < 0) break;
        const from = reverse ? lf + 1 : start,
          to = reverse ? stop : lf;
        if (to - from > MAX_LINE) throw unsafe();
        if (to > from) yield { line: bytes.toString('utf8', from, to), offset: base + from, length: to - from };
        if (reverse) stop = lf;
        else start = lf + 1;
      }
      carry = bytes.subarray(start, stop);
      if (carry.length > MAX_LINE) throw unsafe();
      at = reverse ? pos : at + length;
    }
    if (carry.length)
      yield { line: carry.toString('utf8'), offset: reverse ? 0 : end - carry.length, length: carry.length };
  } finally {
    fs.closeSync(fd);
  }
}

export function rotateTranscript(file: string, id: string, validate: (candidate: string) => void, reset = false): void {
  const stat = fs.lstatSync(file);
  if (stat.size < ROTATE_BYTES) {
    if (reset) throw new Error('История изменилась. Повторите сброс.');
    return;
  }
  if (!stat.isFile()) throw unsafe();
  const dir = path.dirname(file),
    shard = path.basename(dir),
    header = headerOf(file);
  if (header.id !== id || !SESSION_LAYOUT.shard.test(shard)) throw unsafe();
  const inactive = new Set(header.enkiInactive ?? []);
  const offsets = new Map<string, number>();
  const metadata = new Map<string, { offset: number; line: string }>();
  let previous: string | null = null,
    cut = -1;
  for (const { line, offset } of records(file)) {
    if (!offset || !line.trim()) continue;
    const e = parse<SdkEntry>(line);
    if (
      !e ||
      e.parentId !== previous ||
      typeof e.id !== 'string' ||
      !e.id ||
      e.id.length > 256 ||
      offsets.has(e.id) ||
      offsets.size >= 500000
    )
      throw unsafe();
    if (e.type === 'message' && e.message?.role === 'system') {
      for (const tool of e.message.toolsAdded ?? []) inactive.delete(tool.name);
      for (const tool of e.message.toolsRemoved ?? [])
        if (['read', 'bash', 'edit', 'write'].includes(tool.name)) inactive.add(tool.name);
    }
    if (e.type === 'compaction') {
      if (typeof e.summary !== 'string' || !e.summary.trim()) throw unsafe();
      // SDK null becomes the summary's own id. Only Enki's old explicit
      // resets used an empty string. Neither form keeps an earlier entry.
      const marker = e.firstKeptEntryId;
      const legacy = marker === '' && (e.details as { context_reset?: unknown } | undefined)?.context_reset === true;
      cut = legacy || marker === e.id ? offset : offsets.get(marker) ?? -1;
      if (cut < 0) throw unsafe();
    }
    if (['model_change', 'thinking_level_change', 'session_info'].includes(e.type))
      metadata.set(e.type, { offset, line });
    offsets.set(e.id, offset);
    previous = e.id;
  }
  if (reset) cut = stat.size;
  const tooLarge=()=>new Error('Большая история: даже без проверочных кадров активная часть больше 24 МиБ. В меню контекста выберите «Сбросить контекст». Переписка сохранится.');
  if(cut<=0)cut=offsets.values().next().value??-1;
  if(cut<=0)throw tooLarge();
  const key = randomUUID(),
    name = `history-${key}.archive`,
    archive = path.join(dir, name),
    tmp = path.join(dir, `stage-${key}.tmp`);
  const link: Link = { shard, name, end: cut };
  const kept = [...metadata.values()].filter((x) => x.offset < cut).sort((a, b) => a.offset - b.offset);
  const same = () => {
    const s = fs.lstatSync(file);
    if (s.size !== stat.size || s.mtimeMs !== stat.mtimeMs || s.ino !== stat.ino || s.dev !== stat.dev)
      throw unsafe();
  };
  same();
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, JSON.stringify({ ...header, enkiArchive: link, enkiInactive: [...inactive] }) + '\n');
      let parentId: string | null = null;
      const write = (line: string) => {
        const e = parse<SdkEntry>(line);
        if (e.type === 'compaction' && e.firstKeptEntryId === '') e.firstKeptEntryId = e.id;
        if(e.type==='message' && e.message.role==='toolResult' && inspectionTool(e.message.toolName)){
          e.message.content=e.message.content.map(b=>b.type==='image'?{type:'text' as const,text:frameNotice}:b);
        }
        fs.writeFileSync(fd, JSON.stringify({ ...e, parentId }) + '\n');
        if(fs.fstatSync(fd).size>24*1024*1024)throw tooLarge();
        parentId = e.id;
      };
      for (const item of kept) write(item.line);
      // Stream forward instead of buffering an unbounded screenshot-heavy tail.
      if(!reset)for(const row of records(file))if(row.offset>=cut&&row.line.trim())write(row.line);
      if (reset) {
        const resetId = randomUUID();
        write(JSON.stringify({ type: 'compaction', id: resetId, timestamp: new Date().toISOString(),
          firstKeptEntryId: resetId, details: { context_reset: true }, tokensBefore: 0,
          summary: RESET_NOTICE }));
      } else if (parentId !== previous) throw unsafe();
      if (fs.fstatSync(fd).size > 24 * 1024 * 1024) throw unsafe();
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    headerOf(tmp);
    try {
      validate(tmp);
    } catch {
      throw unsafe();
    }
    same();
    // A crash before rename leaves the original live. The only possible leftover
    // is an unreferenced regular file, never an adoptable .jsonl.
    fs.copyFileSync(file, archive, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE);
    fs.chmodSync(archive, 0o600);
    syncOwnedFile(archive);
    syncOwnedDirectory(dir);
    if (fs.statSync(archive).size !== stat.size) throw unsafe();
    same();
    fs.renameSync(tmp, file);
    syncOwnedDirectory(dir);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

// Only byte offsets, never messages. Sequential paging should not repeatedly scan
// the entire suffix. Hints are usable only along the current header's own chain.
const cursors = new Map<string, { name: string; offset: number }>();
// Cursor is always a real message ID, never a client-provided file path.
export function archivePage(
  file: string,
  id: string,
  page: ReturnType<typeof entriesPage>,
  limit: number,
  before?: string,
) {
  if (page.before || !SESSION_LAYOUT.shard.test(path.basename(path.dirname(file)))) return page;
  const line = readHeaderLine(file);
  if (!line?.includes('"enkiArchive"')) return page;
  let header = headerOf(file);
  if (header.id !== id || !header.enkiArchive) return page;
  if (page.messages.length) return { ...page, before: page.messages[0].info.id };
  if (!before) return page;
  const root = path.dirname(path.dirname(file)),
    seen = new Set<string>();
  let found = false,
    bytes = 0,
    count = 0,
    more = false;
  const entries: SdkEntry[] = [];
  const hint = cursors.get(JSON.stringify([file, id, before]));
  let first: { name: string; offset: number } | undefined;
  // The first active message is not in the archived prefix.
  for (const row of records(file)) {
    if (!row.offset || !row.line.trim()) continue;
    const e = parse<SdkEntry>(row.line);
    if (emitsMessage(e)) {
      found = e.id === before;
      break;
    }
  }
  outer: while (header.enkiArchive) {
    const { shard, name, end }: Link = header.enkiArchive;
    if (!SESSION_LAYOUT.shard.test(shard) || !/^history-[0-9a-f-]{36}\.archive$/.test(name) || seen.has(name))
      throw unsafe();
    seen.add(name);
    const dir = path.join(root, shard),
      archive = path.join(dir, name);
    if (!fs.lstatSync(dir).isDirectory() || !fs.lstatSync(archive).isFile()) throw unsafe();
    header = headerOf(archive);
    if (header.id !== id) throw unsafe();
    const jump = !found && hint?.name === name && hint.offset <= end;
    if (jump) found = true;
    for (const row of records(archive, true, jump ? hint!.offset : end)) {
      if (!row.offset || !row.line.trim()) continue;
      const e = parse<SdkEntry>(row.line);
      if (!found) {
        if (e.id === before && emitsMessage(e)) found = true;
        continue;
      }
      if (emitsMessage(e)) {
        if (count >= Math.max(1, Math.min(limit, 1000)) || (count && bytes > PAGE_BYTES)) {
          more = true;
          break outer;
        }
        first = { name, offset: row.offset };
        count++;
      }
      bytes += row.length;
      if (bytes > PAGE_BYTES * 2 || entries.length > 50000) throw unsafe();
      entries.push(e);
    }
  }
  const older = entriesPage(id, entries.reverse(), limit);
  if (more && first && older.messages.length) {
    if (cursors.size >= 512) cursors.clear();
    cursors.set(JSON.stringify([file, id, older.messages[0].info.id]), first);
    return { ...older, before: older.messages[0].info.id };
  }
  return older;
}
