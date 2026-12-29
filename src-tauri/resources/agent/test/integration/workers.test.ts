import { afterEach, it, expect } from 'vitest';
import { harness, newSession, promptCommand, type Harness } from '../helpers.ts';
import { workerTool, workerAction, workerList } from '../../src/extensions/workers.ts';
import { fauxAssistantMessage, fauxToolCall } from '../../src/sdk/testing.ts';
import { snapshot, integrate, review } from '../../src/extensions/worker-files.ts';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
let h: Harness;
afterEach(async () => {
  await h?.stop();
});
it('lets a parent model spawn and join a child through the registered tool without copying its conversation', async () => {
  h = await harness({ altModel: true });
  const dir = h.project('parent');
  const owner = await newSession(h, dir, {
    model: h.model(),
    permission: [{ permission: '*', pattern: '*', action: 'allow' }],
  });
  let childContext = '',
    joined = '';
  h.scripted.setAltResponses([
    async (ctx) => {
      childContext = JSON.stringify(ctx.messages);
      return fauxAssistantMessage('independent-check');
    },
  ]);
  h.scripted.setResponses([
    fauxAssistantMessage(
      [
        fauxToolCall(
          'workers',
          {
            action: 'spawn',
            jobs: [{ key: 'review', role: 'review', task: 'Inspect a fact', title: 'Check', ...h.model('huge') }],
          },
          { id: 'spawn' },
        ),
      ],
      { stopReason: 'toolUse' },
    ),
    fauxAssistantMessage([fauxToolCall('workers', { action: 'wait', keys: ['review'] }, { id: 'join' })], {
      stopReason: 'toolUse',
    }),
    async (ctx) => {
      joined = JSON.stringify(ctx.messages);
      return fauxAssistantMessage('parent report');
    },
  ]);
  await h.command(promptCommand(h, 'parent-command', owner, dir, 'Create a worker. PRIVATE_PARENT_MARKER'));
  expect((await h.waitReceipt('parent-command', ['completed', 'failed'])).state).toBe('completed');
  expect(childContext).toContain('Inspect a fact');
  expect(childContext).not.toContain('PRIVATE_PARENT_MARKER');
  expect(joined).toContain('independent-check');
  expect(h.runtime.catalog.get(owner)?.model?.modelID).toBe(h.model().modelID);
});

it('gives an SDK worker a fresh isolated context and applies only a reviewed result', async () => {
  h = await harness();
  const dir = h.project('worker-test');
  fs.writeFileSync(path.join(dir, 'x.txt'), 'base');
  const owner = await newSession(h, dir, {
    model: h.model(),
    permission: [{ permission: '*', pattern: '*', action: 'allow' }],
  });
  const tool = workerTool(h.runtime, owner);
  let tools: string[] = [];
  h.scripted.setResponses([
    async (ctx) => {
      tools = ctx.tools.map((t) => t.name);
      return fauxAssistantMessage(
        [fauxToolCall('worker_file', { path: 'x.txt', content: 'changed' }, { id: 'write1' })],
        { stopReason: 'toolUse' },
      );
    },
    fauxAssistantMessage('ready'),
  ]);
  const req = {
    action: 'spawn' as const,
    jobs: [{ key: 'one', title: 'Implement', task: 'edit', write: ['x.txt'], ...h.model('medium') }],
  };
  const id = JSON.parse((await tool.execute('1', req)).content[0].text)[0].sessionID;
  expect(h.runtime.catalog.get(id)?.parentId).toBe(owner);
  expect(h.runtime.catalog.get(id)?.model?.modelID).toBe(h.model('medium').modelID);
  const r = await tool.execute('wait', { action: 'wait', keys: ['one'] }, AbortSignal.timeout(10000));
  expect(JSON.parse(r.content[0].text)[0]).toMatchObject({ state: 'completed', result: 'ready' });
  expect(tools).toEqual(['worker_file']);
  expect(fs.readFileSync(path.join(dir, 'x.txt'), 'utf8')).toBe('base');
  const stored = JSON.parse(String(h.runtime.db.get('SELECT value FROM meta WHERE key=?',`worker-job:${owner}:one`)?.value));
  const unreviewed = await review(stored.tree);
  await expect(workerAction(h.runtime,owner,'one','apply',unreviewed.digest)).rejects.toThrow('проверьте');
  const patch = await workerAction(h.runtime, owner, 'one', 'review');
  expect(patch).toMatchObject({ files: [{ name: 'x.txt', conflict: false }] });
  await expect(workerAction(h.runtime, owner, 'one', 'apply', 'wrong')).rejects.toThrow();
  await workerAction(h.runtime, owner, 'one', 'apply', 'digest' in patch ? patch.digest : '');
  expect(fs.readFileSync(path.join(dir, 'x.txt'), 'utf8')).toBe('changed');
  await tool.execute('repeat', req);
  expect(workerList(h.runtime, owner)).toHaveLength(1);
  await expect(workerTool(h.runtime, id).execute('nested', req)).rejects.toThrow();
});
it('runs two isolated workers concurrently, returns the first and then both, rejects overlaps and private cross-chat keys', async () => {
  h = await harness();
  const dir = h.project('parallel');
  const owner = await newSession(h, dir, {
    model: h.model(),
    permission: [{ permission: '*', pattern: '*', action: 'allow' }],
  });
  const tool = workerTool(h.runtime, owner);
  let entered = 0;
  let release!: () => void;
  const held = new Promise<void>((ok) => {
    release = ok;
  });
  const jobs = ['a', 'b'].map((key) => ({ key, title: key, task: 'isolated ' + key, write: [key + '.txt'] }));
  await expect(
    tool.execute('bad', { action: 'spawn', jobs: [jobs[0], { ...jobs[1], write: jobs[0].write }] }),
  ).rejects.toThrow('Пересечение');
  h.scripted.setResponses([
    async () => {
      entered++;
      await held;
      return fauxAssistantMessage('first');
    },
    async () => {
      entered++;
      return fauxAssistantMessage('second');
    },
  ]);
  try {
    await tool.execute('batch', { action: 'spawn', jobs });
    const one = await tool.execute(
      'any',
      { action: 'wait', keys: ['a', 'b'], any: true },
      AbortSignal.timeout(8000),
    );
    expect(entered).toBe(2);
    expect(JSON.parse(one.content[0].text).filter((x: { state: string }) => x.state === 'completed')).toHaveLength(
      1,
    );
    expect(h.runtime.catalog.directories()).toEqual([dir]);
    const other = await newSession(h, dir);
    await expect(workerAction(h.runtime, other, 'a', 'result')).rejects.toThrow('не найден');
  } finally {
    release();
  }
  const both = await tool.execute('all', { action: 'wait', keys: ['a', 'b'] }, AbortSignal.timeout(8000));
  expect(JSON.parse(both.content[0].text).map((x: { state: string }) => x.state)).toEqual([
    'completed',
    'completed',
  ]);
  const res = await h.request<{ jobs: unknown[] }>(
    'GET',
    `/sessions/${owner}/workers?directory=${encodeURIComponent(dir)}`,
  );
  expect(res.body.jobs).toHaveLength(2);
});

it('cancels the isolated child without aborting the parent or replaying its command', async () => {
  h = await harness();
  const dir = h.project('cancel');
  const owner = await newSession(h, dir, { model: h.model() });
  const tool = workerTool(h.runtime, owner);
  h.scripted.setResponses([
    async (_ctx, opts) => {
      await new Promise<void>((resolve) => {
        if (opts?.signal?.aborted) resolve();
        else opts?.signal?.addEventListener('abort', () => resolve(), { once: true });
      });
      return fauxAssistantMessage('cancelled');
    },
  ]);
  const req = { action: 'spawn' as const, jobs: [{ key: 'held', title: 'held', task: 'wait' }] };
  await tool.execute('create', req);
  const id = workerList(h.runtime, owner)[0].sessionID;
  await h.waitReceipt('worker-' + id, ['running']);
  await workerAction(h.runtime, owner, 'held', 'cancel');
  const stopped = await h.waitReceipt('worker-' + id, ['cancelled', 'failed', 'completed']);
  expect(stopped.state).not.toBe('completed');
  await tool.execute('retry', req);
  expect(workerList(h.runtime, owner)).toHaveLength(1);
  expect(h.runtime.catalog.get(owner)?.model?.modelID).toBe(h.model().modelID);
});

it('enforces owner access, allowed models and disable before any new dispatch', async () => {
  h = await harness();
  const dir = h.project('limits');
  const owner = await newSession(h, dir, {
    model: h.model(),
    permission: [{ permission: '*', pattern: '*', action: 'deny' }],
  });
  const tool = workerTool(h.runtime, owner),
    job = { title: 'A', task: 'One fact', key: 'x' };
  const url = `/sessions/${owner}/workers?directory=${encodeURIComponent(dir)}`;
  await expect(tool.execute('denied', { action: 'spawn', jobs: [{ ...job, write: ['x'] }] })).rejects.toThrow(
    'Нет разрешения',
  );
  expect(
    (await h.request('POST', url, { action: 'policy', models: ['other/model'], mode: 'auto', max: 1 })).status,
  ).toBe(200);
  await expect(tool.execute('blocked', { action: 'spawn', jobs: [job] })).rejects.toThrow('не разрешена');
  await h.request('POST', url, { action: 'policy', models: [], mode: 'off', max: 1 });
  await expect(tool.execute('disabled', { action: 'spawn', jobs: [job] })).rejects.toThrow('отключены');
  expect(h.scripted.calls()).toBe(0);
  expect(workerList(h.runtime, owner)).toHaveLength(0);
});

it('isolates dirty Git contents, new files and conflicting edits without changing the real index', async () => {
  h = await harness();
  const dir = fs.realpathSync(h.project('git-worker'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  git('init', '-q');
  fs.writeFileSync(path.join(dir, 'a'), 'staged');
  git('add', 'a');
  fs.writeFileSync(path.join(dir, 'a'), 'dirty');
  fs.writeFileSync(path.join(dir, 'b'), 'untracked');
  const index = git('ls-files', '--stage');
  const tree = await snapshot(h.runtime.paths.data, dir, ['b'], ['a', 'new']);
  expect(tree.git).toBe(true);
  expect(fs.readFileSync(path.join(tree.dir, 'a'), 'utf8')).toBe('dirty');
  expect(fs.readFileSync(path.join(tree.dir, 'b'), 'utf8')).toBe('untracked');
  fs.writeFileSync(path.join(tree.dir, 'a'), 'worker');
  fs.writeFileSync(path.join(tree.dir, 'new'), 'created');
  const patch = await review(tree);
  fs.writeFileSync(path.join(dir, 'a'), 'owner');
  expect(() => integrate(tree, patch.digest)).toThrow();
  expect(fs.existsSync(path.join(dir, 'new'))).toBe(false);
  expect(git('ls-files', '--stage')).toBe(index);
  expect(fs.readFileSync(path.join(dir, 'a'), 'utf8')).toBe('owner');
  await expect(snapshot(h.runtime.paths.data, dir, ['../x'], [])).rejects.toThrow();
  await expect(snapshot(h.runtime.paths.data, dir, ['.env'], [])).rejects.toThrow();
});
