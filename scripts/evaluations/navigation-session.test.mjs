import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { navigationSession } from './navigation-session.mjs';
import { navigationPairs, observeSession } from './session-metrics.mjs';
import { runProcess } from './runner.mjs';

const line = (type, message) => JSON.stringify({ type, message });
test('partial sessions and failed pairs never report a speed win or invent cache hits', () => {
  const partial = observeSession([line('agent_start'), line('message_end', { role: 'assistant', stopReason: 'stop', usage: { input: 10, output: 2 } }), line('agent_end'), line('agent_start')].join('\n'), 2);
  assert.equal(partial.complete, false);
  assert.equal(partial.settledTurns, 1);
  assert.equal(partial.turns.at(-1).settled, false);
  assert.equal(observeSession([line('agent_start'), line('message_end', { role: 'assistant', stopReason: 'aborted' }), line('agent_end')].join('\n'), 1).complete, false);
  const base = { fixture: 'case', fixtureRevision: 'a', engine: 'pi-sdk', repeat: 1, workflow: 'verified', memoryMode: 'off', session: partial,
    providerUsage: { input: 100, output: 20, requests: 2, responsesWithUsage: 2, cachedInput: 0, responsesWithCacheUsage: 1 } };
  const [pair] = navigationPairs([{ ...base, navigationMode: 'off', passed: false }, { ...base, navigationMode: 'tools', passed: true, verifiedSeconds: 2 }]);
  assert.equal(pair.timeDeltaSeconds, null);
  assert.equal(pair.off.input, 100);
  assert.equal(pair.off.cachedInput, null);
  assert.equal(navigationPairs([{ ...base, navigationMode: 'off' }, { ...base, fixtureRevision: 'b', navigationMode: 'tools' }]).length, 2);
});

test('two real pinned SDK sessions continue six staged turns: map is optional and exact search works in both', async t => {
  const out = await mkdtemp(join(tmpdir(), 'enki-nav-pair-'));
  t.after(() => rm(out, { recursive: true, force: true }));
  const model = 'qwen38-flash-next';
  const recorded = [];
  let turnSerial = 0;
  const tools = (name, args) => ({ tool_calls: [{ index: 0, id: `call_${++turnSerial}`, type: 'function', function: { name: `fixture_${name}`, arguments: JSON.stringify(args) } }] });
  const script = (stage, index, map) => {
    const [pricing, checkout] = Object.keys(navigationSession.reference);
    switch (stage) {
      case 1: return [map ? tools('project_map', { query: 'checkout', limit: 4 }) : tools('list', {}), tools('symbol_search', { symbol: 'checkout' }), tools('read', { path: checkout }), tools('check', {}), { content: 'Initial check failed; checkout location confirmed.' }][index];
      case 2: return [tools('read', { path: pricing }), tools('write', { path: pricing, text: navigationSession.reference[pricing] }), tools('check', {}), { content: 'Pricing adjusted and checked.' }][index];
      case 3: return [tools('read', { path: checkout }), tools('write', { path: checkout, text: navigationSession.reference[checkout] }), tools('check', {}), { content: 'Replay behavior adjusted.' }][index];
      case 4: return [{ content: 'Inspected validation paths.' }][index];
      case 5: return [tools('read', { path: 'test/checkout.test.cjs' }), { content: 'Reviewed scope.' }][index];
      case 6: return [tools('check', {}), { content: 'Patched and tested.\nSTATUS: VERIFIED' }][index];
    }
  };
  const server = createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ data: [{ id: model, supported_reasoning_efforts: ['medium'] }] })); return;
    }
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') { res.writeHead(404).end(); return; }
    let raw = ''; for await (const chunk of req) raw += chunk;
    const request = JSON.parse(raw), user = request.messages.filter(m => m.role === 'user');
    const stage = Number(/Stage (\d)\/6:/.exec(JSON.stringify(user.at(-1)))?.[1]);
    const current = request.messages.slice(request.messages.lastIndexOf(user.at(-1)) + 1);
    const index = current.filter(m => m.role === 'tool').length;
    const map = request.tools.some(x => x.function.name === 'fixture_project_map');
    recorded.push({ stage, map, index, userCount: user.length, symbol: request.tools.some(x => x.function.name === 'fixture_symbol_search') });
    const step = script(stage, index, map);
    if (!step) { res.writeHead(422).end(); return; }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const chunk = extra => res.write(`data: ${JSON.stringify({ id: 'fixture-navigation', object: 'chat.completion.chunk', created: 1, model, ...extra })}\n\n`);
    chunk({ choices: [{ index: 0, delta: { role: 'assistant', ...step }, finish_reason: null }] });
    chunk({ choices: [{ index: 0, delta: {}, finish_reason: step.tool_calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 80, completion_tokens: 10, total_tokens: 90,
      ...(map ? { prompt_tokens_details: { cached_tokens: 30 } } : {}) } });
    res.end('data: [DONE]\n\n');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const result = await runProcess(process.execPath, [fileURLToPath(new URL('./runner.mjs', import.meta.url)), '--live', '--output', out,
      '--cases', navigationSession.id, '--navigation', 'compare', '--repeats', '1', '--provider', 'local-qwen', '--effort', 'medium',
      '--base-url', `http://127.0.0.1:${server.address().port}/v1`], { seconds: 35 });
    assert.equal(result.exitCode, 0, result.stdout + result.stderr);
    const report = JSON.parse(await readFile(join(out, 'report.json'), 'utf8'));
    assert.equal(report.complete, true);
    const [off, map] = report.trials;
    for (const trial of [off, map]) {
      assert.equal(trial.status, 'PASS');
      assert.equal(trial.session.plannedTurns, 6); assert.equal(trial.session.settledTurns, 6);
      assert.equal(trial.session.turns[0].toolCalls, 4);
      assert.equal(trial.tools.navigation.searched, 1);
      assert.equal(trial.tools.quality.reproducedBeforeEdit, true);
      assert.equal(trial.quality.neighborPassed, true);
      assert.deepEqual(trial.quality.changedFiles.sort(), Object.keys(navigationSession.reference).sort());
    }
    assert.ok(recorded.every(r => r.stage === r.userCount && r.symbol));
    assert.deepEqual([...new Set(recorded.filter(r => !r.map).map(r => r.stage))], [1, 2, 3, 4, 5, 6]);
    assert.deepEqual([...new Set(recorded.filter(r => r.map).map(r => r.stage))], [1, 2, 3, 4, 5, 6]);
    const [pair] = report.navigationPairs;
    assert.equal(pair.off.mapCalls, 0);
    assert.equal(pair.tools.mapQueryCalls, 1);
    assert.ok(pair.tools.mapBytes > 0);
    assert.equal(pair.off.cachedInput, null);
    assert.ok(pair.tools.cachedInput > 0);
    assert.ok(Number.isFinite(pair.tools.medianFirstResponseMs));
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});
