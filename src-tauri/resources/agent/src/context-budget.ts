// One policy for SDK auto-compaction and its UI explanation. This reserves
// room for the advertised answer without changing the model's actual window.
export function compactionBudget(model: { contextWindow: number; maxTokens: number }, settings: { reserveTokens?: number; keepRecentTokens?: number; triggerRatio?: number } = {}) {
  const window = Math.max(2, Math.floor(model.contextWindow));
  const output = Math.max(1, Math.min(model.maxTokens > 0 ? model.maxTokens : Math.floor(window / 4), Math.floor(window / 2)));
  // Pi 1.8 clamps long responses against input + a 15% tokenizer margin.
  // Its 32k fallback only drops that ratio for short responses. Keep an extra
  // 4096-token buffer for the next boundary/projection, not just the old fixed
  // margin: otherwise a 128k response was clamped to ~92k BEFORE compaction.
  const margin = 4096;
  const responseReserve = output > 32768
    ? Math.max(output + margin, window - Math.floor((window - output - margin) / 1.15))
    : output + margin;
  const requested = Number.isFinite(settings.reserveTokens) && settings.reserveTokens! >= 0 ? settings.reserveTokens! : 0;
  // Small local models lose the thread long before the window is full: compact
  // at a fraction of the window instead of at the last possible moment.
  const ratio = Number.isFinite(settings.triggerRatio) && settings.triggerRatio! > 0 && settings.triggerRatio! < 1 ? settings.triggerRatio! : 0;
  const byRatio = ratio > 0 ? window - Math.floor(window * ratio) : 0;
  // The answer allowance is capped at half the window. Without the cap a model
  // whose declared output plus the 4096 margin reaches the whole window (for
  // example 8192/4096) left a trigger point of one token: every turn compacted
  // again and the summary kept a single token of history. An explicit request
  // or ratio is an owner decision and is not capped this way.
  const answer = Math.min(responseReserve, Math.floor(window / 2));
  const reserveTokens = Math.min(window - 1, Math.max(answer, requested, byRatio));
  const recent = Number.isFinite(settings.keepRecentTokens) && settings.keepRecentTokens! >= 0 ? Math.floor(settings.keepRecentTokens!) : 20_000;
  const keepRecentTokens = Math.min(recent, Math.max(1, Math.floor((window - reserveTokens) / 3)));
  return { reserveTokens, keepRecentTokens, triggerTokens: window - reserveTokens };
}

/** Local providers are configured by the owner with the `local-` prefix. Their
 * smaller models degrade on a nearly full window, so compact earlier. */
export const LOCAL_COMPACTION_TRIGGER_RATIO = 0.68;
export function isLocalProvider(provider: string | undefined): boolean {
  return !!provider && provider.startsWith("local-");
}

export type Threshold = {providerID:string;modelID:string;threshold?:number};
export function budgetSettings(s:{compaction:NonNullable<Parameters<typeof compactionBudget>[1]>;harnessProfiles?:Threshold[]}){
  const thresholds=s.harnessProfiles?.filter(p=>p.threshold!==undefined).map(({providerID,modelID,threshold})=>({providerID,modelID,threshold}));
  return thresholds?.length?{...s.compaction,thresholds}:s.compaction;
}
export type BudgetPolicy = NonNullable<Parameters<typeof compactionBudget>[1]> & {thresholds?:Threshold[]};
export type ContextBudget = ReturnType<typeof compactionBudget> & {
  source: 'profile' | 'catalog' | 'fallback'; policyKey: string;
};
export function policyKey(p: BudgetPolicy,provider?:string,id?:string) {
  const match=p.thresholds?.find(m=>m.providerID===provider&&m.modelID===id);
  return JSON.stringify([p.reserveTokens,p.keepRecentTokens,p.triggerRatio,...(match?[match.threshold]:[])]);
}
/** These Grok routes advertise the entire shared window as max output.
 * Plan for a 32K response plus both SDK margins, not a mandatory half-window
 * response. Pi still dynamically fits the full declared max on each request. */
export function sharedWindowReserve(model:{provider?:string; id?:string; contextWindow:number; maxTokens:number}) {
  if (model.provider !== 'hub-grok' || !/^grok-4\.[567]$/.test(model.id ?? '') ||
      model.contextWindow !== 500000 || model.maxTokens !== model.contextWindow) return undefined;
  return model.contextWindow - Math.floor((model.contextWindow - 32768 - 4096) / 1.15);
}

/** Shared by SDK, public catalogue and legacy/offline UI fallback. */
export function modelBudget(model: {provider:string; id?:string; contextWindow:number; maxTokens:number}, policy: BudgetPolicy = {}) {
  // Only the measured Flash Next route. At 80% there are 31,949 tokens
  // beyond the response allowance; other local profiles retain 68%.
  const flash = model.provider === 'local-qwen' && model.id === 'qwen38-flash-next'
    && model.contextWindow === 262144 && model.maxTokens === 16384;
  const percent=policy.thresholds?.find(p=>p.providerID===model.provider&&p.modelID===model.id)?.threshold;
  const triggerRatio = percent ? percent/100 : policy.triggerRatio ?? (flash ? 0.80 : isLocalProvider(model.provider) ? LOCAL_COMPACTION_TRIGGER_RATIO : undefined);
  const shared = sharedWindowReserve(model);
  if (shared !== undefined) return compactionBudget({...model,maxTokens:32768}, {...policy,triggerRatio,
    reserveTokens:Math.max(shared, Number.isFinite(policy.reserveTokens) ? policy.reserveTokens! : 0)});
  return compactionBudget(model, {...policy,triggerRatio});
}
