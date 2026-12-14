// Runtime-owned on-disk layout. Every path is derived from the data directory
// the native supervisor passes in; nothing is resolved through the user's PATH
// and no external engine's directory is written.
//
//   <data>/runtime.sqlite            metadata, ledger, journal, queue, schedules
//   <data>/runtime.lock              single-writer ownership
//   <data>/sessions/                 Pi SDK session JSONL files (SESSION_LAYOUT)
//   <data>/attachments/<sha256>      prepared bytes of queued prompts
//   <data>/legacy/<archive-id>/      immutable legacy snapshots + manifests
//   <data>/staging/                  in-progress imports (journaled)
//   <data>/pi-agent/                 default Enki-owned Pi agentDir
//   <data>/../workspaces/chats/<id>/ new projectless work; ../chats/<id> stays in place

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** The ONE SDK-free contract for the LIVE mutable data layout. runtimePaths()
 * derives from it, and the trusted remote installer reads it from the verified
 * daemon-control bundle, so the updater can never preserve/restore a different
 * file than the runtime opens. `update-backups/<id>/state.sqlite` is a BACKUP
 * filename only, never a live database. */
export const DATA_LAYOUT = Object.freeze({
  database: "runtime.sqlite",
  databaseCompanions: Object.freeze(["runtime.sqlite-wal", "runtime.sqlite-shm", "runtime.sqlite-journal"] as const),
  sessions: "sessions",
  backups: "update-backups",
});

/** The ONE mutable layout inside `<data>/sessions`, shared by the SDK session
 * shards, journaled legacy continuations, writable Pi CLI imports and the
 * paired update snapshot (platform/update-snapshot.ts):
 *
 *   <sha16(canonical cwd)>/<file>                SDK sessions, branches, continuations
 *   <sha16(canonical cwd)>/.legacy-continuations/ journaled continuation staging only
 *   pi-cli/pi-legacy-<48hex>/<file>          writable Pi CLI import: session.jsonl,
 *                                            ownership.json and SDK-created files
 */
export const SESSION_LAYOUT = Object.freeze({
  shard: /^[a-f0-9]{16}$/,
  continuationStaging: ".legacy-continuations",
  piCli: "pi-cli",
  piCliSession: /^pi-legacy-[a-f0-9]{48}$/,
  piCliTranscript: "session.jsonl",
  piCliOwnership: "ownership.json",
  file: /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/,
});

export interface RuntimePaths {
  data: string;
  db: string;
  sessions: string;
  legacy: string;
  staging: string;
  agentDir: string;
  chats: string;
  legacyChats: string;
}

export function runtimePaths(data: string, agentDir?: string): RuntimePaths {
  if (!path.isAbsolute(data)) throw new Error("Runtime data directory must be absolute.");
  const paths: RuntimePaths = {
    data,
    db: path.join(data, DATA_LAYOUT.database),
    sessions: path.join(data, DATA_LAYOUT.sessions),
    legacy: path.join(data, "legacy"),
    staging: path.join(data, "staging"),
    agentDir: agentDir && path.isAbsolute(agentDir) ? agentDir : path.join(data, "pi-agent"),
    chats: path.join(path.dirname(data), "workspaces", "chats"),
    legacyChats: path.join(path.dirname(data), "chats"),
  };
  for (const dir of [paths.data, paths.sessions, paths.legacy, paths.staging, paths.agentDir])
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return paths;
}

// Check every managed component separately: recursive mkdir would follow a
// replaced parent before we could validate the returned directory.
function folder(dir: string, create = false): boolean {
  if (create) {
    try { fs.mkdirSync(dir, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  }
  const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!stat && !create) return false;
  if (!stat?.isDirectory() || stat.isSymbolicLink()) throw Error('Unsafe workspace directory');
  return true;
}

export function chatWorkspace(paths: RuntimePaths, id: string) {
  if (!/^[A-Za-z0-9-]{12,80}$/.test(id)) throw Error('Некорректный идентификатор рабочего каталога.');
  const legacy = path.join(paths.legacyChats, id), next = path.join(paths.chats, id);
  const parent = path.dirname(paths.chats);
  const old = folder(paths.legacyChats) && folder(legacy);
  const current = folder(parent) && folder(paths.chats) && folder(next);
  if (old && current) throw Error('Ambiguous workspace identity');
  if (!old && !current) { folder(parent, true); folder(paths.chats, true); folder(next, true); }
  const directory = fs.realpathSync(old ? legacy : next);
  return { directory, root: path.dirname(directory) };
}

/** The ONE directory identity of the session store.
 *
 * A folder can be named through an alias — the former `opencode-desktop` app
 * data link, a renamed repository, a volume mounted elsewhere. Hashing the
 * literal string let one real project own several shards, and a chat whose row
 * was written under one spelling lost its transcript under the other. The
 * canonical path is therefore the key whenever the folder exists. A folder that
 * is not present (a volume that is away) keeps its normalized path, so its key
 * stays stable until the volume returns. */
export function canonicalDirectory(directory: string): string {
  try { return fs.realpathSync(directory); } catch { return path.resolve(directory); }
}

/** Canonical path, or null when the folder is not present on this computer. */
export function canonicalExisting(directory: string): string | null {
  try { return fs.realpathSync(directory); } catch { return null; }
}

export function directoryKey(directory: string): string {
  return createHash("sha256").update(canonicalDirectory(directory)).digest("hex").slice(0, 16);
}

/** True when `file` is a regular file that lives inside the runtime-owned
 * sessions root with no symlink hop on the way — the invariant that separates
 * an Enki transcript from an external file. */
export function ownedSessionPath(paths: RuntimePaths, file: string): boolean {
  try {
    const link = fs.lstatSync(file);
    if (!link.isFile() || link.isSymbolicLink()) return false;
    const root = fs.realpathSync(paths.sessions), resolved = fs.realpathSync(file);
    return resolved.startsWith(root + path.sep);
  } catch { return false; }
}

export function sessionDirFor(paths: RuntimePaths, directory: string): string {
  const dir = path.join(paths.sessions, directoryKey(directory));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/** The Pi CLI integration (≤0.2.115) keyed its session folders by FNV-1a 64. */
export function legacyPiDigest(directory: string): string {
  let hash = 0xcbf29ce484222325n;
  for (const byte of Buffer.from(directory, "utf8")) hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
  return hash.toString(16).padStart(16, "0");
}

/** A project directory must be an existing absolute directory. */
export function validDirectory(directory: string): boolean {
  if (!path.isAbsolute(directory) || directory.length > 4096 || directory.includes("\0")) return false;
  try { return fs.statSync(directory).isDirectory(); } catch { return false; }
}
