import { Agent, fetch as http } from 'undici';

// A large local-proxy prefill can take longer than the SDK's default five
// minutes. Do not change the global dispatcher or extend explicit settings.
const first = 600_000,
  idle = 300_000;
const dispatcher = new Agent({ headersTimeout: 0, bodyTimeout: 0 });
export function astraTiming(providerTimeout?: number, httpTimeout?: unknown) {
  const explicit = providerTimeout ?? (typeof httpTimeout === 'number' ? httpTimeout : undefined);
  if (explicit === undefined) return { first, idle };
  const ms = explicit === 0 ? 2147483647 : explicit;
  return { first: ms, idle: ms };
}
export function astraFetch(timing: { first: number; idle: number }): typeof fetch {
  return async (input, init) => {
    const request = new Request(input, init);
    const deadline = new AbortController();
    const signal = AbortSignal.any([request.signal, deadline.signal]);
    const expire = () => deadline.abort();
    let timer = setTimeout(expire, timing.first);
    timer.unref();
    try {
      const response = await http(request.url, {
        method: request.method,
        headers: [...request.headers],
        redirect: 'error',
        signal,
        dispatcher,
        ...(request.body ? { body: await request.text() } : {}),
      });
      const meta = { status: response.status, statusText: response.statusText, headers: [...response.headers] };
      if (!response.body) {
        clearTimeout(timer);
        return new Response(null, meta);
      }
      const reader = response.body.getReader();
      const sse = response.headers.get('content-type')?.includes('text/event-stream');
      const decoder = new TextDecoder();
      let carry = '';
      // SSE comments/heartbeats alone do not count as generation progress.
      return new Response(
        new ReadableStream<Uint8Array>({
          async pull(controller) {
            try {
              const { value, done } = await reader.read();
              if (done) {
                clearTimeout(timer);
                controller.close();
                return;
              }
              const text = carry + decoder.decode(value, { stream: true });
              if (!sse || /(?:^|\n)data:\s*\S/.test(text)) {
                clearTimeout(timer);
                timer = setTimeout(expire, timing.idle);
                timer.unref();
              }
              carry = text.slice(text.lastIndexOf('\n') + 1).slice(-8);
              controller.enqueue(value);
            } catch (error) {
              clearTimeout(timer);
              controller.error(
                deadline.signal.aborted
                  ? new Error('Поток Astra не передаёт данные. Проверьте соединение или выберите другую модель.')
                  : error,
              );
            }
          },
          cancel(reason) {
            clearTimeout(timer);
            return reader.cancel(reason);
          },
        }),
        meta,
      );
    } catch (error) {
      clearTimeout(timer);
      throw error;
    }
  };
}
