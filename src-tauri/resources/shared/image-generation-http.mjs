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
 */
export function createRequest({ fetcher = fetch, token = () => '' }) {
  return async (config, route, { method = 'GET', body, signal, timeout = 30000, raw = false } = {}) => {
    const ac = AbortSignal.any([signal || new AbortController().signal, AbortSignal.timeout(timeout)]);
    for (let attempt = 0; ; attempt++) {
      let response;
      try {
        response = await fetcher(config.endpoint + route, {
          method, signal: ac, redirect: 'error',
          headers: { ...(token() ? { Authorization: 'Bearer ' + token() } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
          body: body ? JSON.stringify(body) : undefined,
        });
      } catch (error) {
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
