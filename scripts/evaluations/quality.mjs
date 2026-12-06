// Evaluation only: no agent, executors or additional permissions. Only aggregate
// observations and synthetic fixture paths leave the trial.
import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';

export function toolObservations() {
  const signatures = new Set();
  const metrics = { repeatedToolCalls: 0, repeatTrackingCapped: false, changedWrites: 0,
    reproducedBeforeEdit: false, checkedAfterLastEdit: false };
  return {
    metrics,
    observe(name, args) {
      if (typeof name !== 'string' || !args || typeof args !== 'object' || Array.isArray(args)) return;
      const ordered = Object.keys(args).sort().map(key => [key, args[key]]);
      const key = createHash('sha256').update(JSON.stringify([name, ordered])).digest('hex');
      if (signatures.has(key)) metrics.repeatedToolCalls++;
      else if (signatures.size < 4096) signatures.add(key);
      else metrics.repeatTrackingCapped = true;
    },
    stateChanged() { signatures.clear(); },
    wrote() { metrics.changedWrites++; metrics.checkedAfterLastEdit = false; signatures.clear(); },
    checked(passed, changedWritesAtStart) {
      if (changedWritesAtStart !== metrics.changedWrites) return; // A concurrent edit invalidated this result.
      if (!metrics.changedWrites && !passed) metrics.reproducedBeforeEdit = true;
      if (metrics.changedWrites) metrics.checkedAfterLastEdit = passed;
    },
  };
}

/** Bounded inventory of declared fixture files, never a scan of owner data.
 * File tools cannot create new paths. A missing or replaced file is a change. */
export async function gradeScope(fixture, work) {
  const changedFiles = [];
  for (const [path, initial] of Object.entries(fixture.files)) {
    const absolute = join(work, path);
    try {
      const stat = await lstat(absolute);
      if (stat.isFile() && stat.size === Buffer.byteLength(initial) && (await readFile(absolute)).equals(Buffer.from(initial))) continue;
    } catch (error) { if (error?.code !== 'ENOENT') throw error; }
    changedFiles.push(path);
  }
  const allowed = new Set(fixture.allowedChanges ?? Object.keys(fixture.reference));
  return { changedFiles, unexpectedFiles: changedFiles.filter(path => !allowed.has(path)) };
}

const MARKER = /^STATUS: (VERIFIED|UNVERIFIED|NEEDS_USER)$/;
export function finishQuality(stdout, outcomePassed) {
  let marker = null;
  for (const line of stdout.split('\n')) {
    let event; try { event = JSON.parse(line); } catch { continue; }
    if (event.type !== 'message_end' || event.message?.role !== 'assistant') continue;
    const { stopReason, content } = event.message;
    marker = null; // An earlier assistant message never speaks for the final one.
    if (stopReason !== 'stop' || !Array.isArray(content)) continue;
    const finalLine = content.filter(part => part?.type === 'text' && typeof part.text === 'string')
      .map(part => part.text).join('\n').trimEnd().split('\n').at(-1);
    marker = MARKER.exec(finalLine ?? '')?.[1] ?? null;
  }
  return { completionClaim: marker, falseReady: marker === 'VERIFIED' ? (typeof outcomePassed === 'boolean' ? !outcomePassed : null) : marker === null ? null : false,
    userHelpRequested: marker === null ? null : marker === 'NEEDS_USER' };
}