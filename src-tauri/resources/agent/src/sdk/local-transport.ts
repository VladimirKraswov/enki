// A local model endpoint (llama.cpp on this Mac, or an SSH-tunnelled proxy) can
// disappear for seconds while the service or tunnel restarts. The SDK retries
// four times in ~14 s and then reports "no connection", even though the model
// was healthy all along. Waiting for the same loopback endpoint is bounded,
// abort-aware. Only errors that establish that no connection was made
// qualify; failing before response headers alone cannot establish that.
import net from "node:net";

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const TRANSPORT = /ECONNREFUSED|ECONNRESET|ECONNABORTED|EPIPE|EHOSTUNREACH|ENETUNREACH|ENETDOWN|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|socket hang up|fetch failed|failed to fetch|connection error|other side closed|UND_ERR/i;

/** Loopback URL of a model provider, or null for a remote host (never waited on). */
export function loopbackEndpoint(base: unknown): URL | null {
  if (typeof base !== "string" || !base) return null;
  let url: URL;
  try { url = new URL(base); } catch { return null; }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return null;
  if (!LOOPBACK.has(url.hostname)) return null;
  return url;
}

/** Only connection-level failures. A model's own error, an HTTP status or a
 * cancellation is reported as is and never retried here. */
export function isTransportFailure(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const value = error as { name?: unknown; message?: unknown; code?: unknown; cause?: unknown };
  if (value.name === "AbortError") return false;
  const text = `${value.code ?? ""} ${value.message ?? ""} ${value.cause instanceof Error ? `${(value.cause as { code?: string }).code ?? ""} ${value.cause.message}` : ""}`;
  return TRANSPORT.test(text);
}

export interface WaitOptions {
  deadlineMs?: number;
  intervalMs?: number;
  connectTimeoutMs?: number;
  signal?: AbortSignal;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  probe?: (host: string, port: number, timeoutMs: number) => Promise<boolean>;
}

/** One TCP connect: the endpoint accepts or refuses it, nothing is sent. */
export function probePort(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise(resolve => {
    const socket = net.connect({ host: host.replace(/^\[|\]$/g, ""), port });
    let settled = false;
    const done = (ok: boolean) => { if (settled) return; settled = true; socket.destroy(); resolve(ok); };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

const defaultSleep = (ms: number) => new Promise<void>(resolve => { const timer = setTimeout(resolve, ms); timer.unref?.(); });

function failedToConnect(error: unknown): boolean {
  if (!isTransportFailure(error)) return false;
  const { code, cause } = error as { code?: string; cause?: { code?: string } };
  return ['ECONNREFUSED', 'UND_ERR_CONNECT_TIMEOUT', 'ENETUNREACH', 'EHOSTUNREACH', 'ENOTFOUND', 'EAI_AGAIN'].includes(cause?.code ?? code ?? '');
}

/** Wait and retry once for a loopback connection that could not be opened.
 * A reset or UND_ERR_SOCKET can occur after the proxy received the request,
 * even if fetch has not returned headers. Do not replay it here. */
export function localRetryFetch(perform: typeof fetch, baseUrl: unknown, options: { signal?: AbortSignal; deadlineMs?: number } = {}): typeof fetch {
  const endpoint = loopbackEndpoint(baseUrl);
  return async (input, init) => {
    try { return await perform(input, init); }
    catch (error) {
      const requestSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
      const signal = options.signal && requestSignal ? AbortSignal.any([options.signal, requestSignal]) : options.signal ?? requestSignal;
      if (!endpoint || signal?.aborted || !failedToConnect(error)) throw error;
      const ready = await waitForEndpoint(endpoint, { signal, deadlineMs: options.deadlineMs });
      if (signal?.aborted) throw signal.reason;
      if (!ready) {
        throw new Error('Локальный API модели не принял соединение за время ожидания. Проверьте сервис модели и туннель.', { cause: error });
      }
      return await perform(input, init);
    }
  };
}

/** True once the endpoint accepts a connection before the deadline. A stop or
 * an aborted request ends the wait immediately with false. */
export async function waitForEndpoint(url: URL, options: WaitOptions = {}): Promise<boolean> {
  const deadline = options.now?.() ?? Date.now();
  const limit = deadline + (options.deadlineMs ?? 90_000);
  const interval = options.intervalMs ?? 1_000;
  const timeout = options.connectTimeoutMs ?? 700;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const probe = options.probe ?? probePort;
  const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
  if (!Number.isSafeInteger(port) || port <= 0) return false;
  for (;;) {
    if (options.signal?.aborted) return false;
    const connected = await probe(url.hostname, port, timeout);
    if (options.signal?.aborted) return false;
    if (connected) return now() <= limit;
    if (now() + interval > limit) return false;
    await sleep(interval);
  }
}

/** The provider fetch the SDK receives. The local wait is part of EVERY API
 * shape (Responses included); the progress observer stays optional and only
 * wraps what actually already exists. */
export function providerFetch(perform: typeof fetch, baseUrl: unknown, options: { signal?: AbortSignal; wrap?: (inner: typeof fetch) => typeof fetch } = {}): typeof fetch {
  const base = localRetryFetch(perform, baseUrl, { signal: options.signal });
  if (!options.wrap) return base;
  // The observer exists only after onPayload; resolve it at request time.
  return (input, init) => options.wrap!(base)(input, init);
}
