import { expect, it } from "vitest";
import net from "node:net";
import http from "node:http";
import { isTransportFailure, loopbackEndpoint, waitForEndpoint } from "../src/sdk/local-transport.ts";

const freePort = () => new Promise<number>((resolve, reject) => {
  const server = net.createServer();
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => { const port = (server.address() as net.AddressInfo).port; server.close(() => resolve(port)); });
});

it("waits only for a loopback model endpoint, never for a remote provider", () => {
  expect(loopbackEndpoint("http://127.0.0.1:8787/v1")?.port).toBe("8787");
  expect(loopbackEndpoint("http://localhost:8080/v1")).not.toBeNull();
  expect(loopbackEndpoint("http://[::1]:8080/v1")).not.toBeNull();
  expect(loopbackEndpoint("https://api.example.com/v1")).toBeNull();
  expect(loopbackEndpoint("http://user:pass@127.0.0.1:1/v1")).toBeNull();
  expect(loopbackEndpoint(undefined)).toBeNull();
});

it("recognises connection failures only, not model errors or user stops", () => {
  expect(isTransportFailure(Object.assign(new Error("Connection error."), { code: "ECONNRESET" }))).toBe(true);
  expect(isTransportFailure(new TypeError("fetch failed"))).toBe(true);
  expect(isTransportFailure(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }))).toBe(true);
  expect(isTransportFailure(Object.assign(new Error("aborted"), { name: "AbortError" }))).toBe(false);
  expect(isTransportFailure(new Error("Модель вернула 400: context length exceeded"))).toBe(false);
  expect(isTransportFailure(undefined)).toBe(false);
});

it("returns as soon as the restarted service accepts a connection", async () => {
  const url = new URL("http://127.0.0.1:1/v1");
  let attempts = 0;
  const ok = await waitForEndpoint(url, { intervalMs: 50, deadlineMs: 5_000, probe: async () => ++attempts >= 3 });
  expect(ok).toBe(true);
  expect(attempts).toBe(3);
});

it("gives up at the deadline and stops immediately on an aborted turn", async () => {
  const url = new URL("http://127.0.0.1:1/v1");
  let now = 0;
  expect(await waitForEndpoint(url, { intervalMs: 1_000, deadlineMs: 3_000, probe: async () => false, now: () => now, sleep: async ms => { now += ms; } })).toBe(false);
  const controller = new AbortController();
  let probes = 0;
  const pending = waitForEndpoint(url, { intervalMs: 10, deadlineMs: 60_000, signal: controller.signal, probe: async () => { probes++; controller.abort(); return false; } });
  expect(await pending).toBe(false);
  expect(probes).toBe(1);
});

it("really waits for a listening socket that starts later", async () => {
  const port = await freePort();
  const url = new URL(`http://127.0.0.1:${port}/v1`);
  const started = Date.now();
  const server = setTimeout(() => { const s = net.createServer(socket => socket.end()); s.listen(port, "127.0.0.1"); }, 300);
  try {
    expect(await waitForEndpoint(url, { intervalMs: 100, deadlineMs: 5_000 })).toBe(true);
    expect(Date.now() - started).toBeGreaterThanOrEqual(250);
  } finally { clearTimeout(server); }
});

it("repeats the request once when a loopback endpoint was restarting, and never for a remote provider", async () => {
  const { localRetryFetch } = await import("../src/sdk/local-transport.ts");
  const refused = () => Object.assign(new Error("Connection error."), { code: "ECONNREFUSED" });
  const port = await freePort();
  const url = `http://127.0.0.1:${port}/v1`;
  let calls = 0, healthy = false;
  const perform = (async () => { calls++; if (!healthy) throw refused(); return new Response("ok"); }) as unknown as typeof fetch;
  // The port is closed now; the "service" starts listening and answering later.
  const timer = setTimeout(() => {
    healthy = true;
    const server = net.createServer(socket => socket.end());
    server.listen(port, "127.0.0.1");
  }, 400);
  try {
    const started = Date.now();
    const response = await localRetryFetch(perform, url, {})(`${url}/responses`, { method: "POST" });
    expect(response.status).toBe(200);
    expect(calls).toBe(2);
    expect(Date.now() - started).toBeGreaterThanOrEqual(300);
  } finally { clearTimeout(timer); }

  calls = 0;
  const remote = (async () => { calls++; throw refused(); }) as unknown as typeof fetch;
  await expect(localRetryFetch(remote, "https://api.example.com/v1", {})("https://api.example.com/v1/responses", {})).rejects.toThrow(/Connection error/);
  expect(calls).toBe(1);

  calls = 0;
  const modelError = (async () => { calls++; throw new Error("Модель вернула 400"); }) as unknown as typeof fetch;
  await expect(localRetryFetch(modelError, url, {})(`${url}/responses`, {})).rejects.toThrow(/400/);
  expect(calls).toBe(1);
});

it('does not repeat a POST already accepted by loopback when the socket closes before headers', async () => {
  let posts = 0;
  const server = http.createServer((request) => {
    request.resume();
    request.on('end', () => { posts++; request.socket.destroy(); });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const url = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}/v1`;
    const { localRetryFetch } = await import('../src/sdk/local-transport.ts');
    await expect(localRetryFetch(fetch, url)(`${url}/responses`, { method: 'POST', body: 'already received' }))
      .rejects.toMatchObject({ cause: { code: 'UND_ERR_SOCKET' } });
    expect(posts).toBe(1);
  } finally { await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
});

it("keeps the local wait for a Responses-shaped provider while the observer stays optional", async () => {
  const { providerFetch } = await import("../src/sdk/local-transport.ts");
  const port = await freePort();
  const url = `http://127.0.0.1:${port}/v1`;
  let calls = 0, healthy = false, wrapped = 0;
  const perform = (async () => { calls++; if (!healthy) throw Object.assign(new Error("Connection error."), { code: "ECONNREFUSED" }); return new Response("ok"); }) as unknown as typeof fetch;
  const timer = setTimeout(() => { healthy = true; const server = net.createServer(socket => socket.end()); server.listen(port, "127.0.0.1"); }, 300);
  try {
    // The observer is not available for Responses traffic: pass no wrap.
    const send = providerFetch(perform, url, {});
    expect((await send(`${url}/responses`, { method: "POST" })).status).toBe(200);
    expect(calls).toBe(2);
  } finally { clearTimeout(timer); }
  calls = 0; healthy = true;
  const observed = providerFetch(perform, url, { wrap: value => { wrapped++; return value; } });
  await observed(`${url}/responses`, {});
  expect(wrapped).toBe(1);
});
