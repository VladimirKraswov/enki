import { expect, it } from "vitest";
import { createRequest } from "../src-tauri/resources/shared/image-generation-http.mjs";

const HUB = "https://hub.fixture.invalid:8443/api/images";
const trustError = (code = "DEPTH_ZERO_SELF_SIGNED_CERT") =>
  Object.assign(TypeError("fetch failed"), { cause: { code } });

it.each(["DEPTH_ZERO_SELF_SIGNED_CERT", "CERT_HAS_EXPIRED", "ERR_TLS_CERT_ALTNAME_INVALID"])("fails closed on %s without redirect, fallback or retry", async code => {
  const seen: string[] = [];
  const request = createRequest({fetcher: async (url: string) => { seen.push(url); throw trustError(code); }, token: () => "fixture"});
  for (const method of ["GET", "POST"]) {
    await expect(request({ endpoint: HUB }, "/jobs", { method })).rejects.toThrow(/проверку TLS/);
  }
  expect(seen).toEqual([`${HUB}/jobs`, `${HUB}/jobs`]);
});

it("uses normal fetch for a different origin including a changed port or scheme", async () => {
  const seen: string[] = [];
  const request = createRequest({hubOrigin: new URL(HUB).origin, hubCa: "must not be used", fetcher: async (url: string) => {
    seen.push(url); return new Response('{"ready":true}');
  }});
  const endpoints = [HUB.replace(":8443", ":8444"), HUB.replace("https:", "http:"), "https://other.fixture.invalid/api/images"];
  for (const endpoint of endpoints) await expect(request({ endpoint }, "/health")).resolves.toEqual({ ready: true });
  expect(seen).toEqual(endpoints.map(endpoint => endpoint + "/health"));
});

it("an already running MCP worker does not send its cached key to the new server", async () => {
  const request = createRequest({keyOrigin: new URL(HUB).origin, token: () => "fixture", fetcher: async () => {
    throw Error("network must not be called");
  }});
  await expect(request({endpoint: "https://other.fixture.invalid"}, "/jobs", {method: "POST"})).rejects.toThrow(/прежний ключ не отправлен/);
});

it("never replays an ambiguous POST or sends it to a previously used endpoint", async () => {
  const seen: string[] = [];
  const request = createRequest({fetcher: async (url: string) => {
    seen.push(url);
    if (url.startsWith(HUB)) throw Object.assign(TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
    return new Response('{"ok":true}');
  }});
  await expect(request({ endpoint: HUB }, "/jobs", { method: "POST", body: { prompt: "x" } })).rejects.toThrow();
  await expect(request({ endpoint: "https://other.fixture.invalid" }, "/health")).resolves.toEqual({ ok: true });
  expect(seen).toEqual([`${HUB}/jobs`, "https://other.fixture.invalid/health"]);
});
