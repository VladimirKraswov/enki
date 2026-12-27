import { describe, expect, it } from 'vitest';
import { streamSimple } from '@earendil-works/pi-ai/api/openai-completions';
import { normalizeContext, type Model, type SimpleStreamOptions } from '@earendil-works/pi-ai';
import { flashNextPayload } from '../src/sdk/flash-next-profile.ts';

const model = { provider: 'local-qwen', id: 'qwen38-flash-next', api: 'openai-completions' };
const request = (effort: string, max_tokens = 65536) => ({ model: model.id, max_tokens, temperature: 1, top_p: 0.95, presence_penalty: 0, messages: [{role: 'user', content: 'fixture'}], chat_template_kwargs: { enable_thinking: effort !== 'off', preserve_thinking: true, reasoning_effort: effort === 'off' ? undefined : effort } });

describe('Flash Next inference profile', () => {
  it.each([['off', 65536, undefined], ['low', 65536, undefined], ['medium', 65536, undefined], ['xhigh', 65536, undefined]] as const)('selects %s without altering messages or history settings', (effort, total, thinking) => {
    const original = request(effort);
    const sent = flashNextPayload(model, original);
    expect(sent).toMatchObject({max_tokens: total, temperature: effort === 'off' ? 0.7 : 1, top_p: effort === 'off' ? 0.8 : 0.95, top_k: 20, min_p: 0, presence_penalty: effort === 'off' ? 1.5 : 0, repetition_penalty: 1, chat_template_kwargs: original.chat_template_kwargs});
    expect(sent).toHaveProperty('messages', original.messages);
    expect((sent as Record<string,unknown>).reasoning_budget_tokens).toBe(thinking);
    expect(original.max_tokens).toBe(65536);
    expect(original.temperature).toBe(1);
  });
  it('preserves the SDK context clamp and room for the answer', () => {
    expect(flashNextPayload(model, request('xhigh', 4000))).toMatchObject({max_tokens: 4000});
    expect(flashNextPayload(model, request('xhigh', 4000))).not.toHaveProperty('reasoning_budget_tokens');
    expect(flashNextPayload(model, request('xhigh', 1))).toMatchObject({max_tokens: 1});
    expect(flashNextPayload(model, {...request('xhigh'), reasoning_budget_tokens: 2000})).toMatchObject({reasoning_budget_tokens: 2000});
  });
  it.each([['off', 65536], ['low', 65536], ['medium', 65536], ['xhigh', 65536]] as const)('sends the actual pinned SDK payload for %s', async (effort, total) => {
    const sdkModel: Model<'openai-completions'> = { ...model, api: 'openai-completions', name: 'Fixture', baseUrl: 'http://127.0.0.1:1/v1', reasoning: true, input: ['text'], contextWindow: 262144, maxTokens: 65536,
      cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0}, thinkingLevelMap: {off: null, low: 'low', medium: 'medium', xhigh: 'xhigh', high: null, minimal: null, max: null},
      compat: {maxTokensField: 'max_tokens', thinkingFormat: 'chat-template', chatTemplateKwargs: {enable_thinking: {$var: 'thinking.enabled'}, preserve_thinking: true, reasoning_effort: {$var: 'thinking.effort'}}}, samplingParams: {temperature: 1, top_p: 0.95, presence_penalty: 0} };
    let sent: unknown;
    const options: SimpleStreamOptions = {apiKey: 'fixture', ...(effort === 'off' ? {} : {reasoning: effort}), onPayload: p => flashNextPayload(sdkModel, p), fetch: async (_url, init) => {
      sent = JSON.parse(String(init?.body));
      const chunk = (delta: object, finish_reason: string | null) => `data: ${JSON.stringify({id: 'c1', object: 'chat.completion.chunk', created: 0, model: model.id, choices: [{index: 0, delta, finish_reason}]})}\n\n`;
      return new Response(chunk({role: 'assistant', content: 'OK'}, null) + chunk({}, 'stop') + 'data: [DONE]\n\n', {headers: {'Content-Type': 'text/event-stream'}});
    }};
    const result = await streamSimple(sdkModel, normalizeContext({messages: [{role: 'user', content: [{type: 'text', text: 'test'}], timestamp: 1}]}), options).result();
    expect(result.stopReason).toBe('stop');
    expect(result.content).toContainEqual({type: 'text', text: 'OK'});
    expect(sent).not.toHaveProperty('reasoning_budget_tokens');
    expect(sent).toMatchObject({max_tokens: total, chat_template_kwargs: {enable_thinking: effort !== 'off', preserve_thinking: true}, temperature: effort === 'off' ? 0.7 : 1, top_p: effort === 'off' ? 0.8 : 0.95});
  });
  it('does not touch another model, an unrecognized request or another API', () => {
    const original = request('xhigh');
    for (const other of [{...model, provider: 'other'}, {...model, id: 'other'}, {...model, api: 'openai-responses'}]) expect(flashNextPayload(other, original)).toBe(original);
    const unknown = request('high');
    expect(flashNextPayload(model, unknown)).toBe(unknown);
    expect(flashNextPayload(model, null)).toBeNull();
  });
});
