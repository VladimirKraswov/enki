// HTTP transport of the image client: one place that decides what a failed or
// oversized answer from the generation service means for the user.

/** A human hint per status code. The service itself reports the reason; a proxy
 * in front of it often reports an HTML page, which must not reach the chat. */
const HINTS = {
  401: 'проверьте API-ключ генератора',
  403: 'проверьте API-ключ генератора',
  404: 'проверьте адрес API',
  413: 'тело запроса больше лимита прокси перед сервисом (исходник уменьшите или поднимите client_max_body_size)',
  422: 'параметры не приняты сервисом',
  400: 'параметры не приняты сервисом',
  429: 'очередь занята',
  503: 'движок недоступен',
};

/** Read a response with a hard size cap, or throw a sentence a person can act on. */
export async function bounded(response, max = 12 * 1024 * 1024) {
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    await response.body?.cancel().catch(() => {});
    let detail = '';
    try { detail = String(JSON.parse(body)?.error?.message ?? ''); } catch {}
    detail = detail.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
    throw Error(`Генератор HTTP ${response.status}: ${detail || HINTS[response.status] || 'проверьте настройки и состояние сервиса'}`);
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > max) { await response.body?.cancel().catch(() => {}); throw Error('Слишком большой ответ генератора'); }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export const wait = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) { reject(Error('Ожидание отменено')); return; }
  const finish = () => { signal?.removeEventListener('abort', abort); resolve(); };
  const timer = setTimeout(finish, ms);
  const abort = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); reject(Error('Ожидание отменено')); };
  signal?.addEventListener('abort', abort, { once: true });
});

/**
 * Requests to the image service.
 *
 * Only GET is retried, and only over a transient gateway failure: a POST that got
 * lost must never be replayed blindly, because it would create a second job.
 *
 * One failure is not a lost request: a certificate the process does not trust
 * breaks the handshake before the request leaves the machine. The credential-free
 * Code Mode child has no reason to trust the Hub's own certificate authority, while
 * the native app does, so such a failure switches this process to the plain-HTTP
 * mirror of the same route (CT201 forwards it) instead of reporting "проверьте связь"
 * and leaving a job uncreated. A configured address of somebody else is never moved.
 */
export const HUB_GATEWAY_HOST = '192.168.31.223';
export const HUB_MIRROR_ENDPOINT = 'http://192.168.31.59:8080/api/images';
const TRUST_FAILURE = /DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT|CERT_HAS_EXPIRED|ERR_TLS_CERT_ALTNAME_INVALID|self[- ]signed|unable to verify/i;

/** TLS errors arrive as the `cause` of a fetch TypeError; the codes are Node's. */
export function isTrustFailure(error) {
  const cause = error?.cause;
  return TRUST_FAILURE.test(`${cause?.code ?? ''} ${cause?.message ?? ''} ${error?.message ?? ''}`);
}

/** The mirror forwards exactly this route; any other path is not ours to guess. */
export function mirrorOf(endpoint) {
  const url = new URL(endpoint);
  return url.hostname === HUB_GATEWAY_HOST && url.pathname === new URL(HUB_MIRROR_ENDPOINT).pathname
    ? HUB_MIRROR_ENDPOINT
    : null;
}

export function createRequest({ fetcher = fetch, token = () => '' }) {
  let mirror = null;
  return async (config, route, { method = 'GET', body, signal, timeout = 30000, raw = false } = {}) => {
    const ac = AbortSignal.any([signal || new AbortController().signal, AbortSignal.timeout(timeout)]);
    for (let attempt = 0; ; attempt++) {
      let response;
      try {
        response = await fetcher((mirror ?? config.endpoint) + route, {
          method, signal: ac, redirect: 'error',
          headers: { ...(token() ? { Authorization: 'Bearer ' + token() } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
          body: body ? JSON.stringify(body) : undefined,
        });
      } catch (error) {
        const mirrorTarget = mirrorOf(config.endpoint);
        if (mirror === null && mirrorTarget && isTrustFailure(error)) { mirror = mirrorTarget; continue; }
        if (method !== 'GET' || attempt >= 2 || ac.aborted) throw error;
        await wait(600 * (attempt + 1), ac);
        continue;
      }
      if (method === 'GET' && [502, 503, 504].includes(response.status) && attempt < 2) {
        await response.body?.cancel();
        await wait(600 * (attempt + 1), ac);
        continue;
      }
      const bytes = await bounded(response);
      if (raw) return bytes;
      if (!bytes.length) return null;
      try { return JSON.parse(bytes); } catch { throw Error('Сервис вернул некорректный JSON'); }
    }
  };
}
