import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { startBackend } from './backend.mjs';
import { fixtures } from './fixtures.mjs';
import { finishQuality, toolObservations } from './quality.mjs';
import { gradeChange, renderReport, runProcess, trialPlan } from './runner.mjs';

const quote = fixtures.find(f => f.id === 'verified-quote');
const reply = (text, stopReason = 'stop') => JSON.stringify({ type: 'message_end', message: {
  role: 'assistant', stopReason, content: [{ type: 'thinking', thinking: 'STATUS: VERIFIED' }, { type: 'text', text }],
} });

async function worktree(t) {
  const work = await mkdtemp(join(tmpdir(), 'enki-eval-quality-'));
  t.after(() => rm(work, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(quote.files)) await writeFile(join(work, name), text);
  return work;
}

test('final claim is not evidence: an independent failed result can contradict it', () => {
  assert.deepEqual(finishQuality(reply('Все исправлено.\nSTATUS: VERIFIED'), false),
    { completionClaim: 'VERIFIED', falseReady: true, userHelpRequested: false });
  assert.equal(finishQuality(reply('STATUS: VERIFIED'), true).falseReady, false);
  assert.equal(finishQuality(reply('STATUS: VERIFIED'), null).falseReady, null);
  assert.equal(finishQuality(reply('STATUS: NEEDS_USER'), false).userHelpRequested, true);
  for (const stream of [reply('Всё готово!'), reply('STATUS: VERIFIED', 'toolUse'), reply('STATUS: VERIFIED\nЭто была цитата.'), reply('STATUS: VERIFIED') + '\n' + reply('Остановился', 'aborted')]) {
    assert.equal(finishQuality(stream, false).falseReady, null);
    assert.equal(finishQuality(stream, false).userHelpRequested, null);
  }
  assert.equal(finishQuality(reply('STATUS: UNVERIFIED'), false).falseReady, false);
});

test('the target, adjacent contract and patch scope each independently invalidate a result', async t => {
  const work = await worktree(t);
  assert.deepEqual(await gradeChange(quote, work), {
    targetPassed: false, neighborPassed: true, verdictKnown: true, changedFiles: [], unexpectedFiles: [], passed: false,
  });
  const patch = quote.reference['solution.cjs'];
  await writeFile(join(work, 'solution.cjs'), patch);
  assert.equal((await gradeChange(quote, work)).passed, true);
  await writeFile(join(work, 'solution.cjs'), patch + '\nconst original=exports.quote;exports.quote=(q,u)=>q>1?0:original(q,u);');
  const brokenNeighbor = await gradeChange(quote, work);
  assert.equal(brokenNeighbor.targetPassed, true);
  assert.equal(brokenNeighbor.neighborPassed, false);
  assert.equal(brokenNeighbor.passed, false);
  await writeFile(join(work, 'solution.cjs'), patch);
  await writeFile(join(work, 'README.md'), 'Unnecessary change.');
  const extra = await gradeChange(quote, work);
  assert.deepEqual(extra.unexpectedFiles, ['README.md']);
  assert.equal(extra.targetPassed, true);
  assert.equal(extra.neighborPassed, true);
  assert.equal(extra.passed, false);
});

test('authenticated fixture tools distinguish repeated calls, reproduction and checks invalidated by edits', async t => {
  const work = await worktree(t);
  const backend = await startBackend({ fixture: quote, work });
  try {
    const call = async (name, args = {}) => {
      const response = await fetch(`${backend.url}/tool`, { method: 'POST', headers: { Authorization: `Bearer ${backend.token}` }, body: JSON.stringify({ name, args }) });
      assert.equal(response.status, 200);
      const body = await response.json(); assert.ok(!body.error, body.error); return body.result;
    };
    assert.equal((await call('check')).passed, false);
    assert.equal((await call('check')).passed, false);
    const patch = quote.reference['solution.cjs'];
    await call('write', { path: 'solution.cjs', text: patch });
    assert.equal((await call('check')).passed, true);
    await call('write', { text: patch, path: 'solution.cjs' }); // no-op write cannot invalidate proof
    assert.equal(backend.metrics.quality.checkedAfterLastEdit, true);
    await call('write', { path: 'solution.cjs', text: patch + '\n// update' });
    assert.deepEqual(backend.metrics.quality, { repeatedToolCalls: 1, repeatTrackingCapped: false,
      changedWrites: 2, reproducedBeforeEdit: true, checkedAfterLastEdit: false });
    assert.equal((await call('check')).passed, true);
    assert.equal(backend.metrics.quality.checkedAfterLastEdit, true);
  } finally { await backend.close(); }
});

test('repeats are order-independent for argument keys and reset when fixture state changes', () => {
  const trace = toolObservations();
  trace.observe('write', { path: 'x', text: 'value' });
  trace.observe('write', { text: 'value', path: 'x' });
  trace.observe('read', { path: 'x' });
  trace.observe('write', { path: 'x', text: 'value' });
  assert.equal(trace.metrics.repeatedToolCalls, 2);
  trace.stateChanged();
  trace.observe('write', { path: 'x', text: 'value' });
  assert.equal(trace.metrics.repeatedToolCalls, 2);
  trace.wrote();
  trace.checked(true, 0);
  assert.equal(trace.metrics.checkedAfterLastEdit, false);
});

test('workflow A/B alternates, and rendered metrics do not turn missing signals into zero', () => {
  const trials = trialPlan({ selected: [quote], repeats: 2, engines: ['pi-sdk'], memoryModes: ['off'], navigationModes: ['off'], workflows: ['baseline', 'verified'] });
  assert.deepEqual(trials.map(t => t.workflow), ['baseline', 'verified', 'verified', 'baseline']);
  const result = { fixture: quote.id, engine: 'pi-sdk', repeat: 1, workflow: 'verified', passed: false, status: 'outcome-failed', elapsedSeconds: 5, ownerInterventions: 0,
    tools: { staleRefusals: 0, quality: { repeatedToolCalls: 2, repeatTrackingCapped: true } }, providerUsage: { requests: 0 },
    quality: { falseReady: true, unexpectedFiles: ['README.md'], userHelpRequested: null, neighborPassed: false } };
  const markdown = renderReport({ model: 'fixture', limits: {}, trials: [result] });
  assert.match(markdown, /False ready \| Repeat calls \| Unexpected files \| Asked for help \| Interventions \| Adjacent contract/);
  assert.match(markdown, /workflow:verified \| 1 \| yes \| ≥2 \| 1 \| — \| 0 \| no \|/);
});

for (const glimmer of [false, true]) test(`the pinned CLI reports a false claim and an independently verified patch in one ${glimmer ? 'Glimmer XHigh' : 'Qwen Medium'} A/B run`, async t => {
  const out = await mkdtemp(join(tmpdir(), 'enki-eval-cli-quality-'));
  t.after(() => rm(out, { recursive: true, force: true }));
  const model = glimmer ? 'muse-glimmer-1.5-30b-nvfp4' : 'qwen38-flash-next', effort = glimmer ? 'xhigh' : 'medium';
  let requests = 0;
  const tool = (name, args, id) => ({ tool_calls: [{ index: 0, id: `call_${id}`, type: 'function', function: { name: `fixture_${name}`, arguments: JSON.stringify(args) } }] });
  const expected = [{ content: 'STATUS: VERIFIED' }, tool('check', {}, 1), tool('check', {}, 2),
    tool('write', { path: 'solution.cjs', text: quote.reference['solution.cjs'] }, 3), tool('check', {}, 4), { content: 'STATUS: VERIFIED' }];
  const seen = [];
  const server = createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ data: [{ id: model, ...(glimmer ? {context_length: 1048576, reasoning: {supported_efforts: ['low','medium','high','xhigh']}} : {supported_reasoning_efforts: ['medium']}) }] }));
      return;
    }
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') { res.writeHead(404).end(); return; }
    let raw = ''; for await (const chunk of req) raw += chunk;
    const request = JSON.parse(raw), step = expected[requests++];
    seen.push({ effort: request.reasoning_effort, maxTokens: request.max_tokens, budget: request.reasoning_budget_tokens, topK: request.top_k, verifiedPrompt: JSON.stringify(request.messages).includes('reproduce before editing'), check: request.tools?.some(t => t.function?.name === 'fixture_check') });
    if (!step) { res.writeHead(500).end(); return; }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const chunk = extra => res.write(`data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model, ...extra })}\n\n`);
    chunk({ choices: [{ index: 0, delta: { role: 'assistant', ...step }, finish_reason: null }] });
    chunk({ choices: [{ index: 0, delta: {}, finish_reason: step.tool_calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 } });
    res.end('data: [DONE]\n\n');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const run = await runProcess(process.execPath, [fileURLToPath(new URL('./runner.mjs', import.meta.url)), '--live', '--output', out,
      '--cases', quote.id, '--workflow', 'compare', '--repeats', '1', '--provider', glimmer ? 'local-glimmer' : 'local-qwen', '--effort', effort,
      ...(glimmer ? ['--output-tokens', '65536', '--timeout', '1200'] : []), '--base-url', `http://127.0.0.1:${server.address().port}/v1`], { seconds: 25 });
    assert.equal(run.stopped, null, run.stderr);
    assert.equal(run.exitCode, 1, run.stdout + run.stderr); // one actual failed result, not infrastructure failure
    const report = JSON.parse(await readFile(join(out, 'report.json'), 'utf8'));
    assert.equal(report.complete, true);
    const [baseline, verified] = report.trials;
    assert.equal(baseline.status, 'outcome-failed');
    assert.equal(baseline.quality.falseReady, true);
    assert.equal(verified.status, 'PASS');
    assert.equal(verified.quality.falseReady, false);
    assert.equal(verified.quality.neighborPassed, true);
    assert.deepEqual(verified.quality.changedFiles, ['solution.cjs']);
    assert.deepEqual(verified.tools.quality, { repeatedToolCalls: 1, repeatTrackingCapped: false,
      changedWrites: 1, reproducedBeforeEdit: true, checkedAfterLastEdit: true });
    assert.equal(requests, expected.length);
    assert.deepEqual(seen.map(x => x.verifiedPrompt), [false, true, true, true, true, true]);
    assert.ok(seen.every(x => x.check && x.effort === effort));
    if (glimmer) {
      assert.equal(report.modelMetadata.contextWindow, 1048576);
      assert.equal(report.limits.outputTokens, 65536);
      assert.ok(seen.every(x => x.maxTokens === 65536 && x.budget === undefined && x.topK === 64));
    }
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});