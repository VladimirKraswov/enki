import { expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { records, rotateTranscript } from '../../src/sessions/transcript-archive.ts';
import { liveSessionFiles } from '../../src/platform/update-snapshot.ts';

async function digest(file: string) {
  const hash = createHash('sha256');
  for await (const b of fs.createReadStream(file)) hash.update(b);
  return hash.digest('hex');
}
import fs from 'node:fs';
import path from 'node:path';
import { harness, newSession, tempDir, promptCommand } from '../helpers.ts';
import { fauxAssistantMessage, fauxToolCall } from '../../src/sdk/testing.ts';

it('reads UTF-8 split across blocks in both directions and rejects unbounded lines', () => {
  const dir = tempDir('lines'),
    file = path.join(dir, 'test.jsonl');
  const lines = ['a'.repeat(524287) + 'Ж', '字'.repeat(200000), 'end'];
  fs.writeFileSync(file, lines.join('\n'));
  const forward = [...records(file)];
  expect(forward.map((x) => x.line)).toEqual(lines);
  expect([...records(file, true)]).toEqual(forward.reverse());
  fs.truncateSync(file, 16 * 1024 * 1024);
  expect(() => [...records(file)]).toThrow(/Большая история/);
});

it('one unreadable interrupted transcript does not block another chat at boot', async () => {
  const data = tempDir('isolated-crash'),
    h = await harness({ data });
  const dir = h.project('bad'),
    id = await newSession(h, dir),
    other = await newSession(h, dir);
  const shard = h.runtime.sessionDir(dir);
  fs.mkdirSync(shard, { recursive: true });
  const file = path.join(shard, 'broken.jsonl');
  fs.writeFileSync(file, 'not a transcript\n');
  h.runtime.catalog.update(id, { sessionFile: file });
  h.runtime.tools.started(id, 'missing', 'bash', null);
  await h.stop();
  const next = await harness({ data });
  try {
    expect(next.runtime.recoveryIssues.some((x) => x.kind === 'session-tools')).toBe(true);
    expect(next.runtime.tools.interrupted(id)).toHaveLength(1);
    expect(fs.readFileSync(file, 'utf8')).toBe('not a transcript\n');
    next.scripted.setResponses([fauxAssistantMessage('ok')]);
    await next.command(promptCommand(next, 'neighbor', other, dir, 'hello'));
    await next.waitReceipt('neighbor', ['completed']);
    expect(next.scripted.calls()).toBe(1);
  } finally {
    await next.stop();
  }
});

it('archives a compacted linear chat, recovers once, pages across the cut and keeps the same chat writable', async () => {
  const data = tempDir('oversize'),
    h = await harness({ data });
  const dir = h.project('big'),
    id = await newSession(h, dir);
  const shard = h.runtime.sessionDir(dir);
  fs.mkdirSync(shard, { recursive: true });
  const file = path.join(shard, 'big.jsonl');
  const timestamp = new Date().toISOString();
  let parentId: string | null = null;
  fs.writeFileSync(file, JSON.stringify({ type: 'session', id, version: 3, cwd: dir, timestamp }) + '\n');
  function add(id: string, fields: object) {
    fs.appendFileSync(file, JSON.stringify({ id, parentId, timestamp, ...fields }) + '\n');
    parentId = id;
  }
  const user = (content: string) => ({ type: 'message', message: { role: 'user', timestamp: 1, content } });
  const padding = 'x'.repeat(250000);
  for (const marker of ['', '', 'self']) {
    const key = marker || `reset-${parentId}`;
    add(key, { type: 'compaction', summary: 'fresh', firstKeptEntryId: marker,
      tokensBefore: 99, ...(marker ? {} : { details: { context_reset: true } }) });
  }
  for (let n = 0; n < Number(process.env.ENKI_RECOVERY_ROWS ?? 280); n++) add('old' + n, user(padding));
  add('already', {
    type: 'message',
    message: {
      role: 'toolResult',
      toolCallId: 'done',
      toolName: 'bash',
      content: [{ type: 'text', text: 'ok' }],
      isError: false,
      timestamp: 1,
    },
  });
  add('older', user('previous'));
  add('keep', user('newer'));
  add('summary', {
    type: 'compaction',
    summary: 'retained summary',
    firstKeptEntryId: 'keep',
    tokensBefore: 90000,
  });
  // A system delta survived the cut, but the original tool declarations did not.
  add('delta', { type: 'message', message: { role: 'system', content: 'updated', timestamp: 2 } });
  add('action', {
    type: 'message',
    message: fauxAssistantMessage([fauxToolCall('bash', {}, { id: 'unfinished' })], { stopReason: 'toolUse' }),
  });
  const size = fs.statSync(file).size;
  h.runtime.catalog.update(id, { sessionFile: file });
  h.runtime.tools.started(id, 'done', 'bash', null);
  h.runtime.tools.started(id, 'unfinished', 'bash', null);
  await h.stop();
  const original = await digest(file);
  const copy = vi.spyOn(fs, 'copyFileSync').mockImplementationOnce(() => {
    throw new Error('disk full fixture');
  });
  try {
    expect(() => rotateTranscript(file, id, () => {})).toThrow('disk full fixture');
  } finally {
    copy.mockRestore();
  }
  expect(await digest(file)).toEqual(original);
  const next = await harness({ data });
  try {
    const rec = next.runtime.catalog.get(id)!;
    expect(next.runtime.recoveryIssues).toEqual([]);
    expect(next.runtime.tools.interrupted(id)).toEqual([]);
    expect(next.scripted.calls()).toBe(0);
    expect(fs.statSync(file).size).toBeLessThan(10000);
    expect(fs.readFileSync(file, 'utf8')).not.toContain('"toolCallId":"done"');
    expect(
      fs
        .readdirSync(shard)
        .some((name) => name.endsWith('.archive') && fs.statSync(path.join(shard, name)).size === size),
    ).toBe(true);
    const snapshotFiles = liveSessionFiles(path.dirname(shard));
    const archived = snapshotFiles.find((f) => f.endsWith('.archive'))!;
    expect(await digest(path.join(path.dirname(shard), archived))).toBe(original);
    const page = next.runtime.registry.historyPage(rec, 50);
    expect(page.before).toBe('keep');
    expect(next.runtime.registry.historyPage(rec, 1, page.before).messages.map((m) => m.info.id)).toEqual([
      'older',
    ]);
    expect(
      page.messages
        .flatMap((m) => m.parts)
        .filter((p) => p.callID === 'unfinished' && p.state?.status === 'error'),
    ).toHaveLength(1);
    let tools: string[] = [];
    next.scripted.setResponses([ctx => {
      tools = ctx.tools?.map(t => t.name) ?? [];
      return fauxAssistantMessage('ok');
    }]);
    await next.command(promptCommand(next, 'resume', id, dir, 'continue'));
    const resumed = await next.waitReceipt('resume', ['completed', 'rejected', 'failed', 'cancelled']);
    expect(resumed.state, resumed.error ?? 'resume').toBe('completed');
    expect(next.scripted.calls()).toBe(1);
    expect(tools).toEqual(expect.arrayContaining(['bash', 'read', 'edit', 'write', 'question']));
    expect(next.runtime.registry.historyPage(rec, 1, 'keep').messages[0]?.info.id).toBe('older');
    const older = next.runtime.registry.historyPage(rec, 2, 'older');
    expect(older.messages).toHaveLength(2);
    expect(next.runtime.registry.historyPage(rec, 1, older.before).messages[0]?.info.id).toBe(
      'old' + (Number(process.env.ENKI_RECOVERY_ROWS ?? 280) - 3),
    );
  } finally {
    await next.stop();
  }
});
