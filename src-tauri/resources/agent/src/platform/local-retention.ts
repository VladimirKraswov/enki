// Only the local desktop writer may rotate these. Remote installer journals
// can reference a specific generation and must never use this policy.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { verifySessionSnapshot, validSnapshot, liveSessionFiles } from './update-snapshot.ts';
import { syncOwnedDirectory, openOwnedFileForSync } from './owned-sync.ts';

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const version = /^runtime-[a-f0-9]{16}-(\d{13})\.sqlite$/;
function directory(p: string) {
  if (!fs.lstatSync(p).isDirectory() || fs.realpathSync(p) !== p) throw Error('Unsafe backup root');
}
function regular(file: string) {
  const s = fs.lstatSync(file);
  if (!s.isFile() || s.nlink !== 1) throw Error('Not a private file');
  return s;
}
function database(file: string, digest?: string) {
  const size = regular(file).size;
  if (size < 512 || fs.existsSync(file + '-journal') || (fs.existsSync(file + '-wal') && regular(file + '-wal').size)) throw Error('Incomplete backup');
  const fd = openOwnedFileForSync(file);
  try {
    const buf = Buffer.alloc(1024 * 1024), hash = createHash('sha256');
    let n = fs.readSync(fd, buf);
    if (n < 100 || buf.toString('ascii', 0, 16) !== 'SQLite format 3\0' || (buf.readUInt16BE(16) === 1 ? 65536 : buf.readUInt16BE(16)) * buf.readUInt32BE(28) !== size) throw Error('Invalid SQLite snapshot');
    if (digest) {
      while (n) { hash.update(buf.subarray(0, n)); n = fs.readSync(fd, buf); }
      if (hash.digest('hex') !== digest) throw Error('Snapshot digest mismatch');
    }
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  return size;
}
function checkLatest(file: string) {
  const db = new DatabaseSync(pathToFileURL(file).href + '?immutable=1', { readOnly: true });
  try {
    if (db.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok') throw Error('Backup integrity failed');
  } finally { db.close(); }
}
export function rotateVersions(data: string, keep: string) {
  const root = path.join(data, 'backups'), newest = version.exec(keep);
  if (!newest) throw Error('Invalid version backup');
  directory(root);
  database(path.join(root, keep)); checkLatest(path.join(root, keep)); syncOwnedDirectory(root);
  for (const name of fs.readdirSync(root)) {
    const older = version.exec(name);
    if (!older || Number(older[1]) >= Number(newest[1])) continue;
    const file = path.join(root, name);
    try {
      if (['-wal','-shm','-journal'].some(ext => fs.existsSync(file + ext))) continue;
      database(file); fs.unlinkSync(file);
    } catch { /* ambiguous or busy: retain */ }
  }
}
function paired(data: string, id: string) {
  if (!uuid.test(id)) throw Error('Invalid backup ID');
  const dir = path.join(data, 'update-backups', id);
  directory(dir);
  const record = path.join(dir, 'receipt.json'), db = path.join(dir, 'state.sqlite');
  if (regular(record).size > 65536) throw Error('Invalid receipt');
  const r = JSON.parse(fs.readFileSync(record, 'utf8'));
  if (r.id !== id || r.relativePath !== `update-backups/${id}/state.sqlite` || !Number.isSafeInteger(r.createdAt) || r.createdAt <= 0 || !validSnapshot(r.sessions) || typeof r.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(r.sha256)) throw Error('Invalid receipt');
  if (database(db, r.sha256) !== r.bytes) throw Error('Wrong backup size');
  const sessions = path.join(dir, 'sessions'); directory(sessions);
  liveSessionFiles(sessions); // reject links before opening any manifest paths
  const files = verifySessionSnapshot(data, id, r.sessions);
  return { dir, db, sessions, files, time: Number(r.createdAt) };
}
export function rotatePairs(data: string, keep: string) {
  const root = path.join(data, 'update-backups'); directory(root);
  const latest = paired(data, keep); checkLatest(latest.db);
  for (const id of fs.readdirSync(root)) {
    if (id === keep || !uuid.test(id)) continue;
    try {
      const dir = path.join(root, id); directory(dir);
      if (fs.readdirSync(dir).sort().join('|') !== 'receipt.json|sessions|sessions.json|state.sqlite') continue;
      const old = paired(data, id);
      if (old.time >= latest.time) continue;
      // Never recursively delete a backup directory, unknown files or receipts.
      for (const entry of old.files) fs.unlinkSync(path.join(old.sessions, entry.path));
      fs.unlinkSync(old.db);
      const parents = new Set<string>();
      for (const entry of old.files) {
        for (let p = path.dirname(path.join(old.sessions, entry.path)); p !== old.sessions; p = path.dirname(p)) parents.add(p);
      }
      for (const p of [...parents].sort().reverse()) fs.rmdirSync(p);
      fs.rmdirSync(old.sessions);
    } catch { /* partial, unreadable or unpublished: do not sweep */ }
  }
}
