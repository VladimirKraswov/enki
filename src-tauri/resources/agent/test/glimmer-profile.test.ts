import { describe, expect, it } from 'vitest';
import { streamSimple } from '@earendil-works/pi-ai/api/openai-completions';
import { normalizeContext, type Model, type SimpleStreamOptions } from '@earendil-works/pi-ai';
import { glimmerPayload } from '../src/sdk/glimmer-profile.ts';

const model: Model<'openai-completions'> = {
  provider: 'local-glimmer', id: 'muse-glimmer-1.5-30b-nvfp4', api: 'openai-completions', name: 'Glimmer fixture', baseUrl: 'http://127.0.0.1:1/v1', reasoning: true, input: ['text','image'], contextWindow: 1048576, maxTokens: 65536,
  cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0}, thinkingLevelMap: {off: null, minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: null},
  compat: {maxTokensField: 'max_tokens', supportsDeveloperRole: false, supportsReasoningEffort: true, supportsMidConvoSystemMessages: true, supportsStore: false, supportsStrictMode: false},
  samplingParams: {temperature: 1, top_p: 0.95, top_k: 64},
};
const request = (reasoning_effort: string | undefined, max_tokens = 65536) => ({model: model.id, reasoning_effort, max_tokens, ...model.samplingParams, messages: [{role: 'user', content: 'fixture'}]});
const cases = [['low', 16384, 8192], ['medium', 32768, 24576], ['high', 49152, 36864], ['xhigh', 65536, 49152]] as const;

function fixtureFetch(capture: (body: Record<string, unknown>) => void): NonNullable<SimpleStreamOptions['fetch']> {
  return async (_url, init) => {
    capture(JSON.parse(String(init?.body)));
    const chunk = (delta: object, finish_reason: string | null) => `data: ${JSON.stringify({id: 'c1', object: 'chat.completion.chunk', created: 0, model: model.id, choices: [{index: 0, delta, finish_reason}]})}\n\n`;
    return new Response(chunk({role: 'assistant', reasoning_content: 'fixture thought'}, null) + chunk({content: 'OK'}, null) + chunk({}, 'stop') + 'data: [DONE]\n\n', {headers: {'Content-Type': 'text/event-stream'}});
  };
}

describe('Glimmer Basalt profile', () => {
  it.each(cases)('sets %s budget, without changing the model-card sampling or history', async (effort, total, budget) => {
    let sent: unknown;
    const result = await streamSimple(model, normalizeContext({messages: [{role: 'user', content: 'fixture', timestamp: 1}]}), {apiKey: 'fixture', reasoning: effort, onPayload: payload => glimmerPayload(model, payload), fetch: fixtureFetch(body => sent = body)}).result();
    expect(result.stopReason).toBe('stop');
    expect(result.content).toContainEqual({type: 'text', text: 'OK'});
    expect(sent).toMatchObject({reasoning_effort: effort, max_tokens: total, reasoning_budget_tokens: budget, temperature: 1, top_p: 0.95, top_k: 64});
  });
  it('uses Low for an omitted level; there is no real Off and no silent default XHigh', () => {
    for (const effort of [undefined, 'none', 'off', 'minimal']) expect(glimmerPayload(model, request(effort))).toMatchObject({reasoning_effort: 'low', max_tokens: 16384, reasoning_budget_tokens: 8192});
    const unknown = request('unknown'); expect(glimmerPayload(model, unknown)).toBe(unknown);
  });
  it('keeps a smaller context/summary cap, explicit lower budget and explicit sampling', () => {
    const original = {...request('high', 4096), temperature: 0.2, thinking_budget_tokens: 1000};
    const result = glimmerPayload(model, original);
    expect(result).toMatchObject({max_tokens: 4096, reasoning_budget_tokens: 1000, temperature: 0.2, messages: original.messages});
    expect(result).not.toHaveProperty('thinking_budget_tokens');
    expect(glimmerPayload(model, request('xhigh', 4000))).toMatchObject({max_tokens: 4000, reasoning_budget_tokens: 3000});
    expect(glimmerPayload(model, request('xhigh', 1))).not.toHaveProperty('reasoning_budget_tokens');
    expect(original.thinking_budget_tokens).toBe(1000);
    expect(glimmerPayload({...model, provider: 'local-qwen'}, original)).toBe(original);
  });
  it('replays reasoning_content and preserves the original position and role of a late system message', async () => {
    const first = await streamSimple(model, normalizeContext({messages: [{role: 'user', content: 'first', timestamp: 1}]}), {apiKey: 'fixture', reasoning: 'high', fetch: fixtureFetch(() => {})}).result();
    expect(first.content.some(c => c.type === 'thinking' && c.thinking === 'fixture thought')).toBe(true);
    const context = normalizeContext({messages: [{role: 'system', content: 'initial system', timestamp: 1}, {role: 'user', content: 'first', timestamp: 2}, first, {role: 'system', content: 'late system', timestamp: 3}, {role: 'user', content: 'second', timestamp: 4}]});
    let old: Record<string, unknown> | undefined, sent: Record<string, unknown> | undefined;
    // The prior catalog omitted the capability: SDK folds later system text into the leading one.
    const before = {...model, compat: {...model.compat, supportsMidConvoSystemMessages: false}};
    await streamSimple(before, context, {apiKey: 'fixture', reasoning: 'high', fetch: fixtureFetch(body => old = body)}).result();
    await streamSimple(model, context, {apiKey: 'fixture', reasoning: 'high', onPayload: p => glimmerPayload(model, p), fetch: fixtureFetch(body => sent = body)}).result();
    const roles = (value: Record<string, unknown> | undefined) => (value?.messages as Array<{role:string}>).map(m => m.role);
    expect(roles(old)).toEqual(['system', 'user', 'assistant', 'user']);
    expect(roles(sent)).toEqual(['system', 'user', 'assistant', 'system', 'user']);
    expect(sent?.messages).toEqual(expect.arrayContaining([expect.objectContaining({role:'assistant', reasoning_content:'fixture thought'}), {role:'system', content:'late system'}]));
  });
});
