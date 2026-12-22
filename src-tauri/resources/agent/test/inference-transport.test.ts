import { expect, it, vi } from 'vitest';
import { InferenceObserver, ModelSlotQueue, stableTools } from '../src/sdk/inference-transport.ts';
import { parseInferenceProgress, type InferenceProgress } from '../src/inference-progress.ts';
import { compactionBudget } from '../src/context-budget.ts';

const tool = (name: string) => ({ type: 'function', function: { name, description: 'same', parameters: { type: 'object', properties: {} } } });
const payload = { messages: [{ role: 'system', content: 'stable instructions' }], tools: [tool('a'), tool('z')] };
const sse = (value: unknown) => `data: ${JSON.stringify(value)}\r\n\r\n`;
const progress = (processed: number, cache = 20, total = 100) => ({ prompt_progress: { total, processed, cache, time_ms: processed * 10 } });
const delta = (value: object) => ({ choices: [{ delta: value }] });
async function consume(request: ReturnType<InferenceObserver['begin']>, wire: string) {
  const bytes = new TextEncoder().encode(wire);
  const original = new ReadableStream<Uint8Array>({ start(c) { for (let i = 0; i < bytes.length; i += 7) c.enqueue(bytes.slice(i, i + 7)); c.close(); } });
  const response = await request.wrap(async () => new Response(original, { headers: { 'Content-Type': 'text/event-stream', 'X-Original': 'yes' } }))('http://fixture.invalid');
  expect(response.headers.get('X-Original')).toBe('yes');
  expect(await response.text()).toBe(wire);
}

it('reads request-local vLLM timing, accepted drafts (no bonus), cache and bounded GPU comments without changing the wire',async()=>{
 const samples:unknown[]=[];const observer=new InferenceObserver(()=>{});
 const req=observer.begin(payload,undefined,undefined,s=>samples.push(s));
 const gpu={used:31422,total:32607,watts:559.5,load:99,temp:72};
 const usage={prompt_tokens:10000,prompt_tokens_details:{cached_tokens:9000},completion_tokens:201};
 const metrics={queue_time_ms:100,time_to_first_token_ms:600,generation_time_ms:2000,speculative_decoding:{num_spec_steps:10,num_accepted_draft_tokens:48,num_spec_tokens:15,mean_acceptance_length:5.8}};
 await consume(req,':enki-gpu {bad}\n\n:enki-gpu '+JSON.stringify({...gpu,private:'not forwarded'})+'\n\n'+sse({usage,metrics})+'data: [DONE]\n\n');
 expect(samples).toEqual([{},gpu,{...gpu,ttft:.6,decode:100,prefill:2000,fresh:1000,reused:90,accepted:4.8,proposed:15}]);
});
it('never carries telemetry between streams or fabricates unknown counters',async()=>{
 const samples:unknown[]=[];const observer=new InferenceObserver(()=>{});
 const start=()=>observer.begin(payload,undefined,undefined,s=>samples.push(s));const old=start(),current=start();
 await consume(old,sse({usage:{prompt_tokens:5},metrics:{time_to_first_token_ms:123}}));
 await consume(current,':enki-gpu {"temp":-1}\n\n'+sse({usage:{prompt_tokens:5,prompt_tokens_details:{cached_tokens:6}},metrics:{time_to_first_token_ms:70}}));
 expect(samples).toEqual([{},{},{ttft:.07}]);
});
it('forwards fragmented SSE byte-for-byte while publishing measured progress and decoding phases', async () => {
  const out: InferenceProgress[] = []; let now = 1000;
  const observer = new InferenceObserver(p => { out.push(p); now += 1500; }, () => now);
  await consume(observer.begin(payload), sse(progress(20)) + sse(progress(80)) + sse(progress(100))
    + sse(delta({ reasoning_content: 'мысль' })) + sse(delta({ content: 'Ответ' })) + 'data: [DONE]\n\n');
  expect(out.map(p => p.phase)).toEqual(['waiting', 'prefill', 'prefill', 'prefill', 'reasoning', 'answer']);
  expect(out[2]).toMatchObject({ total: 100, processed: 80, cached: 20, cache: 'reused' });
  expect(new Set(out.map(p => p.requestID)).size).toBe(1);
});
it('rejects regressing/invalid metadata without corrupting or truncating the answer', async () => {
  const out: InferenceProgress[] = [];
  const request = new InferenceObserver(p => out.push(p)).begin(payload);
  await consume(request, sse(progress(30)) + sse(progress(10)) + sse(progress(110))
    + sse({ prompt_progress: { total: 100, processed: 50, cache: -1, time_ms: 1 } }) + sse(delta({ content: 'safe' })) + sse(progress(100)));
  expect(out.map(p => p.phase)).toEqual(['waiting', 'prefill', 'answer']);
  expect(parseInferenceProgress({ ...out[1], processed: Infinity })).toBeUndefined();
  expect(parseInferenceProgress({ ...out[1], cached: 80, processed: 20 })).toBeUndefined();
});
it('fences stale requests, aborts and sessions; a retry has a distinct request identity', async () => {
  const a: InferenceProgress[] = [], b: InferenceProgress[] = [];
  const observer = new InferenceObserver(p => a.push(p));
  const old = observer.begin(payload), current = observer.begin(payload);
  await consume(old, sse(progress(100)));
  expect(a).toHaveLength(2);
  const controller = new AbortController();
  const aborted = new InferenceObserver(p => b.push(p)).begin(payload, controller.signal);
  controller.abort(); await consume(aborted, sse(progress(100)));
  expect(b).toHaveLength(1);
  current.end(); await consume(current, sse(progress(100)));
  expect(a[0].requestID).not.toBe(a[1].requestID);
  expect(a).toHaveLength(2);
});
it('bounds and throttles observation, passes vendor errors/usage and large tool frames unchanged', async () => {
  const out: InferenceProgress[] = [];
  const request = new InferenceObserver(p => out.push(p), () => 1000).begin(payload);
  let wire = sse(progress(20));
  for (let i = 21; i < 100; i++) wire += sse(progress(i));
  wire += sse({ choices: [{ delta: { tool_calls: [{ function: { arguments: 'x'.repeat(100_000) } }] } }] });
  wire += 'data: malformed\n\n' + sse(progress(100)) + sse({ error: { message: 'provider error' } }) + sse({ choices: [], usage: { total_tokens: 123 } });
  await consume(request, wire);
  expect(out.filter(p => p.phase === 'prefill')).toHaveLength(2);
});
it('canonicalizes only unique tool definitions; keeps transcript, user intent and explicit defaults', () => {
  const changedOrder = { ...payload, tools: [...payload.tools].reverse() };
  expect(stableTools(changedOrder)).toEqual(stableTools(payload));
  expect((stableTools(changedOrder) as typeof payload).messages).toBe(payload.messages);
  const duplicate = { ...payload, tools: [tool('a'), tool('a')] };
  expect(stableTools(duplicate)).toBe(duplicate);
});
it('distinguishes a real prefix change from a cold or reused cache without exposing prompt text', async () => {
  const out: InferenceProgress[] = [], observer = new InferenceObserver(p => out.push(p));
  await consume(observer.begin(stableTools(payload)), sse(progress(0, 0)));
  expect(out.at(-1)?.cache).toBe('cold');
  await consume(observer.begin(stableTools({ ...payload, tools: [...payload.tools].reverse() })), sse(progress(0, 0)));
  expect(out.at(-1)?.cache).toBe('cold');
  await consume(observer.begin({ ...payload, messages: [{ role: 'system', content: 'changed private instructions' }] }), sse(progress(0, 0)));
  expect(out.at(-1)?.cache).toBe('prefix_changed');
  expect(JSON.stringify(out)).not.toContain('private instructions');
});
it('reserves a full answer for SDK compaction and bounds the retained tail on small models', () => {
  expect(compactionBudget({ contextWindow: 262144, maxTokens: 32768 })).toEqual({ reserveTokens: 36864, keepRecentTokens: 20000, triggerTokens: 225280 });
  const small = compactionBudget({ contextWindow: 8192, maxTokens: 512 });
  expect(small.reserveTokens).toBeGreaterThanOrEqual(512);
  expect(small.keepRecentTokens).toBeLessThan(small.triggerTokens);
  expect(compactionBudget({ contextWindow: 262144, maxTokens: 32768 }, { reserveTokens: 65536 }).reserveTokens).toBe(65536);
});
it('orders single-slot model requests FIFO and releases a slot on every completion path', () => {
  const slots = new ModelSlotQueue();
  const a = slots.enter('svc\u0000m'), b = slots.enter('svc\u0000m'), c = slots.enter('other\u0000m');
  expect([slots.behind(a), slots.behind(b), slots.behind(c)]).toEqual([false, true, false]);
  slots.release(a); slots.release(a);
  expect([slots.behind(b), slots.behind(c)]).toEqual([false, false]);
  slots.release(b); slots.release(c);
  const d = slots.enter('svc\u0000m');
  expect(slots.behind(d)).toBe(false);
});
it('names a queued request behind a live one, clears the claim when the slot frees, and never blames another service', async () => {
  vi.useFakeTimers();
  try {
    const slots = new ModelSlotQueue();
    const a: InferenceProgress[] = [], b: InferenceProgress[] = [], other: InferenceProgress[] = [];
    const first = new InferenceObserver(p => a.push(p), () => 1000).begin(payload, undefined, { slots, key: 'svc' });
    expect(a[0].queued).toBeUndefined();
    const second = new InferenceObserver(p => b.push(p), () => 1000).begin(payload, undefined, { slots, key: 'svc' });
    expect(b[0]).toMatchObject({ phase: 'waiting', queued: true });
    const foreign = new InferenceObserver(p => other.push(p), () => 1000).begin(payload, undefined, { slots, key: 'other-service' });
    expect(other[0].queued).toBeUndefined();
    first.end(); // the earlier chat's request finished; our stream is still silent
    await vi.advanceTimersByTimeAsync(600);
    expect(b.length).toBe(2);
    expect(b[1]).toMatchObject({ phase: 'waiting' });
    expect(b[1].queued).toBeUndefined();
    second.end(); foreign.end();
  } finally { vi.useRealTimers(); }
});
it('releases the queue slot on stream flush and on abort, so the next chat is not blamed', async () => {
  const slots = new ModelSlotQueue();
  const observer = new InferenceObserver(() => {}, () => 1000);
  const streamed = observer.begin(payload, undefined, { slots, key: 'svc' });
  await consume(streamed, sse(progress(100)) + 'data: [DONE]\n\n');
  const out: InferenceProgress[] = [];
  const next = new InferenceObserver(p => out.push(p), () => 1000).begin(payload, undefined, { slots, key: 'svc' });
  expect(out[0].queued).toBeUndefined();
  next.end();
  const controller = new AbortController();
  const aborted = new InferenceObserver(() => {}, () => 1000).begin(payload, controller.signal, { slots, key: 'svc' });
  controller.abort();
  const after: InferenceProgress[] = [];
  const third = new InferenceObserver(p => after.push(p), () => 1000).begin(payload, undefined, { slots, key: 'svc' });
  expect(after[0].queued).toBeUndefined();
  aborted.end(); third.end();
});
