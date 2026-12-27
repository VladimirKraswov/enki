// Only sampling depends on Thinking. Leave SDK context fit, explicit caller
// budgets and Strata's native answer_room intact, including summary requests.
export function flashNextPayload(model: { provider: string; id: string; api: string }, payload: unknown): unknown {
  if (model.provider !== 'local-qwen' || model.id !== 'qwen38-flash-next' || model.api !== 'openai-completions' || !payload || typeof payload !== 'object') return payload;
  const body = payload as Record<string, unknown>;
  const template = body.chat_template_kwargs as Record<string, unknown> | undefined;
  const off = template?.enable_thinking === false;
  if (!off && !['low', 'medium', 'xhigh'].includes(String(template?.reasoning_effort))) return payload;
  return { ...body, temperature: off ? 0.7 : 1, top_p: off ? 0.8 : 0.95, top_k: 20,
    min_p: 0, presence_penalty: off ? 1.5 : 0, repetition_penalty: 1 };
}
