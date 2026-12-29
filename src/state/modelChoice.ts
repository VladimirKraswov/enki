import type { AppState } from './types';
import type { Session } from '../api/types';
export function localEfforts(providerID:string,modelID:string){
  if(providerID==='local-qwen4'&&modelID==='qwen4-35b-a3b')return {levels:['off','low','high','xhigh'],initial:'low'};
  if(providerID==='local-glimmer'&&modelID==='muse-glimmer-1.5-30b-nvfp4')return {levels:['low','medium','high','xhigh'],initial:'high'};
  if(providerID==='local-qwen'&&modelID==='qwen38-flash-next')return {levels:['low','medium','xhigh'],initial:'medium'};
}
export interface ModelChoice { providerID: string; modelID: string; variant?: string | null }
/** Selection policy on already-normalized data. No network, probes, writes or silent fallback. */
export function chooseModel(state: AppState, context: {
  projectless: boolean; activeModel?: Session['model']; draftChoice?: ModelChoice;
  defaultVariant: (providerID: string, modelID: string) => string | null;
}): ModelChoice | null {
    const dir = context.projectless ? "@chats" : (state.directory ?? "");
    const sessionId = state.activeSessionId;
    const availableDefault = (pid: string, mid: string) => {
      const model = state.providers.find(p => p.id === pid)?.models[mid];
      // Older runtimes may name a valid custom default before listing it.
      // A current explicit denial wins; absence of the additive field keeps
      // the existing default contract rather than erasing the owner's choice.
      return !model?.access || model.access.state === "available";
    };
    const sessionChoice = sessionId
      ? legacyModelChoice(state, `session:${sessionId}`)
      : undefined;
    // Identity is durable; availability is a separate, changing observation.
    // Losing discovery/auth must never silently replace a chat's chosen model
    // with a provider default (or make a running conversation look model-less).
    // Runtime admission still validates auth, routing and exact readiness.
    // Only an explicit completed switch advances the chat's revision. A
    // deferred Desktop choice made against that revision still wins.
    const revision = context.activeModel?.selectionRevision ?? 0;
    if (sessionChoice && (!revision || (state.prefs.modelChoiceRevision?.[`session:${sessionId}`] ?? 0) >= revision))
      return sessionChoice;
    const active = sessionId
      ? context.activeModel
      : undefined;
    if (active?.id) {
      return {
        providerID: active.providerID,
        modelID: active.id,
        variant: active.variant ?? null,
      };
    }
    if (!sessionId) {
      if (context.draftChoice && context.draftChoice === legacyModelChoice(state,dir || '*')) return context.draftChoice;
      // A previous folder selection is not an explicit choice in this composer.
      const glimmer='muse-glimmer-1.5-30b-nvfp4';
      if(state.providers.some(p=>p.id==='local-glimmer'&&p.models[glimmer])&&availableDefault('local-glimmer',glimmer))
        return {providerID:'local-glimmer',modelID:glimmer,variant:'high'};
      const modelID='qwen38-flash-next';
      for (const providerID of ['local-qwen','local-qwen-next']) {
        if (state.providers.some(p=>p.id===providerID && p.models[modelID]))
          return {providerID,modelID,variant:context.defaultVariant(providerID,modelID)};
      }
    }
    const stored = legacyModelChoice(state, dir || "*") ?? legacyModelChoice(state, "*");
    if (stored)
      return stored;
    const configuredDefault = state.configModel?.split("/");
    if (
      configuredDefault &&
      configuredDefault.length > 1 &&
      state.connectedProviderIds.includes(configuredDefault[0]) && availableDefault(configuredDefault[0], configuredDefault.slice(1).join("/"))
    ) {
      return {
        providerID: configuredDefault[0],
        modelID: configuredDefault.slice(1).join("/"),
        variant: context.defaultVariant(
          configuredDefault[0],
          configuredDefault.slice(1).join("/"),
        ),
      };
    }
    const defaults = state.providerDefaults;
    if (defaults) {
      for (const [pid, mid] of Object.entries(defaults)) {
        if (state.connectedProviderIds.includes(pid) && availableDefault(pid, mid))
          return {
            providerID: pid,
            modelID: mid,
            variant: context.defaultVariant(pid, mid),
          };
      }
    }
    for (const pid of state.connectedProviderIds) {
      const provider = state.providers.find((p) => p.id === pid);
      const first = provider && Object.values(provider.models).find(m => availableDefault(pid, m.id));
      if (first)
        return {
          providerID: pid,
          modelID: first.id,
          variant: context.defaultVariant(pid, first.id),
        };
    }
    return null;
}

export function parseModelId(
  value: string | undefined | null,
): { providerID: string; modelID: string } | null {
  const parts = (value ?? "").trim().split("/");
  if (parts.length < 2 || !parts[0] || !parts.slice(1).join("/")) return null;
  return { providerID: parts[0], modelID: parts.slice(1).join("/") };
}

/** Choices saved for former Pi CLI chats (`pi::<scope>`) still resolve after the migration. */
export function legacyModelChoice(state: AppState, key: string): ModelChoice | undefined {
  return state.prefs.modelChoice[key] ?? state.prefs.modelChoice[`pi::${key}`];
}
