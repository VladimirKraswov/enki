import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { tempDir } from './temp-files.ts';
import { rotatePairs, rotateVersions } from '../src/platform/local-retention.ts';
import { snapshotSessions } from '../src/platform/update-snapshot.ts';

function database(file: string) {
  const db = new DatabaseSync(file);
  try { db.exec('CREATE TABLE meta(key TEXT, value TEXT)'); } finally { db.close(); }
}
it('retains receipts, ignores incomplete copies and refuses a damaged replacement or redirected root', () => {
  const data = tempDir('rotation'), root = path.join(data, 'update-backups');
  const session = path.join(data, 'sessions', '0123456789abcdef');
  fs.mkdirSync(session, {recursive:true}); fs.writeFileSync(path.join(session, 'a.jsonl'), 'synthetic');
  function pair(time: number) {
    const id = randomUUID(), dir = path.join(root, id), file = path.join(dir, 'state.sqlite');
    fs.mkdirSync(dir, {recursive:true}); database(file);
    const sessions = snapshotSessions(data, id), raw = fs.readFileSync(file);
    fs.writeFileSync(path.join(dir,'receipt.json'), JSON.stringify({id, sessions, createdAt:time, bytes:raw.length,
      relativePath:`update-backups/${id}/state.sqlite`, sha256:createHash('sha256').update(raw).digest('hex')}));
    return {id,dir,file};
  }
  const old = pair(1), partial = pair(2), damaged = pair(3), current = pair(4), later = pair(5);
  fs.unlinkSync(path.join(partial.dir, 'receipt.json'));
  fs.writeFileSync(path.join(damaged.dir,'sessions','0123456789abcdef','a.jsonl'),'broken');
  expect(() => rotatePairs(data, damaged.id)).toThrow();
  expect(fs.existsSync(old.file)).toBe(true);
  const link = path.join(data, 'link'); fs.symlinkSync(root,link,'junction');
  fs.symlinkSync(old.dir,path.join(root, randomUUID()),'junction');
  rotatePairs(data,current.id);
  expect(fs.existsSync(old.file)).toBe(false);
  expect(fs.existsSync(path.join(old.dir,'receipt.json'))).toBe(true);
  expect(fs.existsSync(path.join(old.dir,'sessions.json'))).toBe(true);
  for(const p of [current,later,damaged,partial]) expect(fs.existsSync(p.file)).toBe(true);
  expect(fs.readFileSync(path.join(session,'a.jsonl'),'utf8')).toBe('synthetic');
  fs.renameSync(root, root+'-saved'); fs.symlinkSync(root+'-saved', root,'junction');
  expect(() => rotatePairs(data,later.id)).toThrow();
});
it('does not replace a version backup with a broken database or prune unrelated files', () => {
  const data = tempDir('rotation'), dir = path.join(data,'backups'); fs.mkdirSync(dir);
  const old = 'runtime-0123456789abcdef-1700000000001.sqlite', keep = 'runtime-0123456789abcdef-1700000000002.sqlite';
  database(path.join(dir,old)); database(path.join(dir,'unmanaged.sqlite'));
  fs.writeFileSync(path.join(dir,keep),'incomplete');
  expect(() => rotateVersions(data,keep)).toThrow(); expect(fs.existsSync(path.join(dir,old))).toBe(true);
  fs.unlinkSync(path.join(dir,keep)); database(path.join(dir,keep)); rotateVersions(data,keep);
  expect(fs.readdirSync(dir).sort()).toEqual([keep,'unmanaged.sqlite']);
});
