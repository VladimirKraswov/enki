// HTTP transport of the image client: one place that decides what a failed or
// oversized answer from the generation service means for the user.
import { request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';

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
    const body = (await readBody(response, 16 * 1024).catch(() => Buffer.alloc(0))).toString('utf8');
    let detail = '';
    try { detail = String(JSON.parse(body)?.error?.message ?? ''); } catch {}
    detail = detail.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
    throw Error(`Генератор HTTP ${response.status}: ${detail || HINTS[response.status] || 'проверьте настройки и состояние сервиса'}`);
  }
  return readBody(response, max);
}

async function readBody(response, max) {
  if (!response.body) return Buffer.alloc(0);
  const chunks = [];
  let size = 0;
  // Closing the async iterator on throw cancels the locked stream itself.
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > max) throw Error('Слишком большой ответ генератора');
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
 * Only the native launcher supplies the local Hub trust anchor. It is used for
 * the configured HTTPS origin only, in the MCP host, never in the script isolate.
 * There is no redirect and no automatic downgrade to a plaintext mirror.
 */
const TRUST_FAILURE = /^(DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT(?:_LOCALLY)?|CERT_HAS_EXPIRED|CERT_NOT_YET_VALID|ERR_TLS_CERT_ALTNAME_INVALID)$/;

function pinnedFetch(url, init, ca) {
  return new Promise((resolve, reject) => {
    const headers = { ...init.headers, ...(init.body && { 'Content-Length': Buffer.byteLength(init.body) }) };
    const req = httpsRequest(url, { method: init.method, signal: init.signal, headers, ca, rejectUnauthorized: true, agent: false }, msg => {
      const status = msg.statusCode ?? 502;
      if (status >= 300 && status < 400) {
        msg.destroy();
        reject(Error('Соединение с генератором перенаправлено. Проверьте сохранённый URL.'));
        return;
      }
      const body = [204, 205].includes(status) ? null : Readable.toWeb(msg);
      if (!body) msg.resume();
      resolve(new Response(body, { status }));
    });
    req.once('error', reject);
    req.end(init.body);
  });
}

export function createRequest({ fetcher = fetch, token = () => '', keyOrigin, hubOrigin, hubCa }) {
  return async (config, route, { method = 'GET', body, signal, timeout = 30000, raw = false } = {}) => {
    const ac = AbortSignal.any([signal || new AbortController().signal, AbortSignal.timeout(timeout)]);
    for (let attempt = 0; ; attempt++) {
      const url = new URL(config.endpoint + route);
      const key = token();
      if (key && keyOrigin && url.origin !== keyOrigin)
        throw Error('Адрес генератора изменился. Переподключите Code Mode или MCP генератора: прежний ключ не отправлен.');
      let response;
      try {
        const init = {
          method, signal: ac, redirect: 'error',
          headers: { ...(key ? { Authorization: 'Bearer ' + key } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
          body: body ? JSON.stringify(body) : undefined,
        };
        response = hubCa && url.protocol === 'https:' && url.origin === hubOrigin
          ? await pinnedFetch(url, init, hubCa)
          : await fetcher(url.href, init);
      } catch (error) {
        if (TRUST_FAILURE.test(error?.cause?.code ?? error?.code ?? ''))
          throw Error('Соединение с генератором не прошло проверку TLS. Проверьте адрес и сертификат Hub. Запрос не перенаправлен.');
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
