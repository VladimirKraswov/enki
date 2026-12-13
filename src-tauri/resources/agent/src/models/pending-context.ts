import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readOwnerModels, saveOwnerModels } from './owner-config.ts';

// Local maintenance handoff for a busy profile. No credentials, arbitrary paths,
// new models or provider settings in the request. Only increase known windows.
export function contextPlan(content: string, provider: string, windows: Record<string,number>) {
  return {expected:createHash('sha256').update(content).digest('hex'), provider, windows};
}
export function plannedContext(content: string, plan: ReturnType<typeof contextPlan>, strict = true) {
  const {expected,provider,windows} = plan;
  if (typeof provider !== 'string' || !windows || typeof windows !== 'object' || Array.isArray(windows) ||
      strict && contextPlan(content,provider,windows).expected !== expected) throw Error('Stale context request');
  const profile = JSON.parse(content);
  const p = profile.providers?.[provider];
  if (!Array.isArray(p?.models)) throw Error('Missing provider');
  for (const [id,value] of Object.entries(windows)) {
    const matches = p.models.filter((m:{id:string}) => m.id === id);
    const m = matches[0];
    if (matches.length !== 1 || p.modelOverrides?.[id] || m.baseUrl || m.headers || (m.api && m.api !== p.api) ||
        !Number.isSafeInteger(value) || value < 4096 || value > 2_097_152 || value <= (m.maxTokens ?? 16384) ||
        value < (m.contextWindow ?? 0)) throw Error('Invalid context request');
    m.contextWindow = value;
  }
  return JSON.stringify(profile,null,2)+'\n';
}

/** Startup only, before the SDK opens its model registry or accepts commands. */
export function applyPendingContext(agentDir: string) {
  const request = path.join(agentDir,'pending-context.json');
  const file = path.join(agentDir,'models.json');
  try {
    const raw = readOwnerModels(request);
    if (!raw) return 'absent';
    const before = readOwnerModels(file), requestText = JSON.parse(raw);
    // The owner's explicit request names exact models and only raises their
    // published window. A profile written since the request (catalog refresh)
    // is still acceptable: every model is re-validated below.
    let content: string;
    try { content = plannedContext(before, requestText); }
    catch { content = plannedContext(before, requestText, false); }
    saveOwnerModels(file, before, content);
    if (readOwnerModels(request) === raw) fs.unlinkSync(request);
    return 'applied';
  } catch { return 'rejected'; }
}
