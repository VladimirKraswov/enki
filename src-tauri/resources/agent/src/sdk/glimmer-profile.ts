// Preserve the SDK's fitted ceiling, explicit caller budgets and vendor sampling.
// Omit automatic numeric budgets: Basalt's answer-room reserves the answer.
export function glimmerPayload(model: { provider: string; id: string; api: string }, payload: unknown): unknown {
  if (model.provider !== 'local-glimmer' || model.id !== 'muse-glimmer-1.5-30b-nvfp4' || model.api !== 'openai-completions' || !payload || typeof payload !== 'object') return payload;
  const body = payload as Record<string, unknown>;
  const given = body.reasoning_effort;
  // No native Off. Avoid accidentally selecting Basalt's implicit XHigh.
  return given == null || given === 'none' || given === 'off' || given === 'minimal'
    ? { ...body, reasoning_effort: 'low' } : payload;
}
