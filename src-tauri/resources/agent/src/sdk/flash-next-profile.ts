// Strata Flash Next only. The SDK has already fitted its requested max_tokens
// to the context; never enlarge that value here (including summary requests).
const limits = {
  off: { total: 16384, reasoning: 0 },
  low: { total: 16384, reasoning: 8192 },
  medium: { total: 32768, reasoning: 24576 },
  xhigh: { total: 65536, reasoning: 49152 },
} as const;

type Route = { provider: string; id: string; api: string };
export function flashNextPayload(model: Route, payload: unknown): unknown {
  if (model.provider !== 'local-qwen' || model.id !== 'qwen38-flash-next' || model.api !== 'openai-completions' || !payload || typeof payload !== 'object') return payload;
  const body = payload as Record<string, unknown>;
  const template = body.chat_template_kwargs as Record<string, unknown> | undefined;
  const effort = template?.enable_thinking === false ? 'off' : template?.reasoning_effort;
  if (typeof effort !== 'string' || !Object.hasOwn(limits, effort)) return payload;
  const { total, reasoning } = limits[effort as keyof typeof limits];
  const max = body.max_tokens;
  if (typeof max !== 'number' || !Number.isSafeInteger(max) || max < 1) return payload;
  const max_tokens = Math.min(max, total);
  const off = effort === 'off';
  const next: Record<string, unknown> = { ...body, max_tokens,
    temperature: off ? 0.7 : 1.0, top_p: off ? 0.8 : 0.95, top_k: 20,
    min_p: 0, presence_penalty: off ? 1.5 : 0, repetition_penalty: 1 };
  // At least a quarter of the available output is reserved for the answer.
  // Strata recognizes reasoning_budget_tokens independently of the template.
  const explicit = body.reasoning_budget_tokens ?? body.thinking_token_budget ?? body.thinking_budget ?? body.thinking_budget_tokens;
  const cap = Math.min(reasoning, Math.floor(max_tokens * 0.75),
    typeof explicit === 'number' && Number.isSafeInteger(explicit) && explicit > 0 ? explicit : Infinity);
  // Normalize Strata's aliases so no second budget can supersede our cap.
  for (const name of ['reasoning_budget_tokens', 'thinking_token_budget', 'thinking_budget', 'thinking_budget_tokens']) delete next[name];
  if (!off && cap > 0) next.reasoning_budget_tokens = cap;
  return next;
}
