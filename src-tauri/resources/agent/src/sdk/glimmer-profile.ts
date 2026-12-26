// Basalt's Glimmer dialect has four strengths (8/32/256/512), not a true
// non-thinking mode. Its official sampling is identical at every strength.
const limits = {
  low: { total: 16384, reasoning: 8192 },
  medium: { total: 32768, reasoning: 24576 },
  high: { total: 49152, reasoning: 36864 },
  xhigh: { total: 65536, reasoning: 49152 },
} as const;

type Route = { provider: string; id: string; api: string };
export function glimmerPayload(model: Route, payload: unknown): unknown {
  if (model.provider !== 'local-glimmer' || model.id !== 'muse-glimmer-1.5-30b-nvfp4' || model.api !== 'openai-completions' || !payload || typeof payload !== 'object') return payload;
  const body = payload as Record<string, unknown>;
  const given = body.reasoning_effort;
  // SDK requests without an effort (e.g. a non-thinking internal request)
  // must not silently run Basalt's default XHigh. Low is the actual minimum.
  const effort = given == null || given === 'none' || given === 'off' || given === 'minimal' ? 'low' : given;
  if (typeof effort !== 'string' || !Object.hasOwn(limits, effort)) return payload;
  const max = body.max_tokens;
  if (typeof max !== 'number' || !Number.isSafeInteger(max) || max < 1) return payload;
  const { total, reasoning } = limits[effort as keyof typeof limits];
  const max_tokens = Math.min(max, total);
  const thinking = body.thinking && typeof body.thinking === 'object' ? body.thinking as Record<string, unknown> : undefined;
  const explicit = body.reasoning_budget_tokens ?? body.thinking_budget_tokens ?? body.reasoning_budget ?? thinking?.budget_tokens;
  const cap = Math.min(reasoning, Math.floor(max_tokens * 0.75),
    typeof explicit === 'number' && Number.isSafeInteger(explicit) && explicit > 0 ? explicit : Infinity);
  const next: Record<string, unknown> = { ...body, reasoning_effort: effort, max_tokens };
  // The catalog already declares the vendor's sampling. Do not invent an
  // alternate profile or overwrite explicit request sampling overrides.
  for (const name of ['reasoning_budget_tokens', 'thinking_budget_tokens', 'reasoning_budget']) delete next[name];
  if (thinking && 'budget_tokens' in thinking) {
    const { budget_tokens: _budget, ...rest } = thinking;
    if (Object.keys(rest).length) next.thinking = rest;
    else delete next.thinking;
  }
  if (cap > 0) next.reasoning_budget_tokens = cap;
  return next;
}
