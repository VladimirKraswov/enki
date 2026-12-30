import { Agent, fetch as pinnedFetch } from 'undici';

// The native supervisor supplies the paired public certificate, never its device key.
// Do not widen TLS trust for other providers or follow redirects with the relay key.
let agent: Agent | undefined;
export function grokFetch(perform: typeof fetch, base: string): typeof fetch {
  return async (input, init) => {
    const origin = process.env.ENKI_GROK_ORIGIN;
    const ca = process.env.ENKI_GROK_CA;
    const url = String(input instanceof Request ? input.url : input);
    if (!origin?.startsWith('https://') || base !== `${origin}/api/grok/v1` ||
        (url !== `${base}/responses` && url !== `${base}/models` && url !== `${base}/usages`)) throw new Error('Grok требует подключения к своему Hub.');
    if (!ca) return perform(input, { ...init, redirect: 'error' });
    // Node 24's built-in dispatcher protocol differs from undici 8. Use a
    // matched fetch/Agent pair and bridge the SDK's JSON and SSE via Web APIs.
    const request = new Request(input, init);
    const result = await pinnedFetch(url, { method: request.method, headers: [...request.headers],
      signal: request.signal, redirect: 'error', dispatcher: agent ??= new Agent({connect:{ca}}),
      ...(request.body ? { body: await request.text() } : {}) });
    return new Response(result.body, { status: result.status, headers: [...result.headers] });
  };
}
