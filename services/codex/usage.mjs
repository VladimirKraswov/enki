// Imported by the private Responses gateway. No account identifiers, raw
// billing payload, model usage or OAuth material cross the gateway boundary.
export function windows(data) {
  const usages = {};
  for (const w of [data?.rate_limit?.primary_window, data?.rate_limit?.secondary_window]) {
    const key = w?.limit_window_seconds === 18000 ? 'limit5h' : w?.limit_window_seconds === 604800 ? 'limit7d' : null;
    if (!key || !Number.isFinite(w.used_percent) || w.used_percent < 0 || w.used_percent > 100) continue;
    const stamp = Number.isSafeInteger(w.reset_at) && w.reset_at > 0 && w.reset_at < 32503680000 ? new Date(w.reset_at * 1000).toISOString() : null;
    usages[key] = { usedRatio: w.used_percent / 100, resetAt: stamp };
  }
  return Object.keys(usages).length ? { usages } : null;
}

export async function usage(auth, signal) {
  const response = await fetch('https://chatgpt.com/backend-api/wham/usage', {
    signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]), redirect: 'error',
    headers: await auth(),
  });
  if (!response.ok) { await response.body?.cancel(); return null; }
  return windows(await response.json());
}
