import { ApiError } from '../api/http';
import { isNative, platform } from '../native/platform';

// Only a confirmed local filesystem denial. Never retry a write, a
// prompt or a command. Consumers fence readbacks against project/host changes.
const pending = new Map<string, Map<string, () => void>>();
const offered = new Set<string>();
export function noteFolderDenial(error: unknown, local: boolean, directory: string, source: 'files'|'snapshot', recheck: () => void) {
  if (!local || !directory || !(error instanceof ApiError) || !error.filesystemDenied || !isNative() || platform() !== 'macos') return;
  if (offered.has(directory) && !pending.has(directory)) return;
  const checks = pending.get(directory) ?? new Map<string, () => void>();
  checks.set(source, recheck);
  pending.set(directory, checks);
  window.dispatchEvent(new Event('enki-folder-denied'));
}
export function takeFolderRecovery(directory: string | null | undefined) {
  for (const key of pending.keys()) if (key !== directory) pending.delete(key);
  if (!directory) return;
  const checks = pending.get(directory);
  if (!checks || offered.has(directory)) return;
  offered.add(directory);
  return () => {
    pending.delete(directory);
    for (const check of checks.values()) check();
  };
}
