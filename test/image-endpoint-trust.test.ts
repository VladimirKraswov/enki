// The Hub gateway answers with its own certificate. The native app trusts it, the
// credential-free Code Mode child does not — and a refused certificate is not a
// lost request: the handshake breaks before the request leaves the machine. This is
// exactly what used to make «нарисуй баннер» fail with «проверьте связь» and no job.
import { expect, it } from "vitest";
import {
  createRequest,
  isTrustFailure,
  mirrorOf,
  HUB_MIRROR_ENDPOINT,
} from "../src-tauri/resources/shared/image-generation-http.mjs";

const HUB = "https://192.168.31.223:8443/api/images";
const trustError = () =>
  Object.assign(TypeError("fetch failed"), {
    cause: Object.assign(Error("self-signed certificate"), {
      code: "DEPTH_ZERO_SELF_SIGNED_CERT",
    }),
  });

it("names a refused certificate as a trust failure, not any socket error", () => {
  expect(isTrustFailure(trustError())).toBe(true);
  expect(isTrustFailure(Error("Генератор HTTP 502: unable to verify"))).toBe(true);
  expect(isTrustFailure(Object.assign(Error("fetch failed"), { cause: { code: "ECONNRESET" } }))).toBe(false);
  expect(isTrustFailure(undefined)).toBe(false);
});

it("mirrors only the Hub gateway, keeping the configured route", () => {
  expect(mirrorOf(HUB)).toBe("http://192.168.31.59:8080/api/images");
  expect(mirrorOf("https://192.168.31.223:8443/api/images/gpu")).toBeNull();
  expect(mirrorOf("https://generator.example.com/api/images")).toBeNull();
  expect(mirrorOf("http://192.168.31.59:8080/api/images")).toBeNull();
});

it("sends a POST once, to the mirror, when the gateway certificate is refused", async () => {
  const seen = [];
  const request = createRequest({
    fetcher: async (url, init) => {
      seen.push({ url, method: init.method, body: init.body });
      if (url.startsWith(HUB)) throw trustError();
      return new Response(JSON.stringify({ id: "a1b2c3d4-0000-0000-0000-000000000000", state: "queued" }));
    },
    token: () => "ключ",
  });
  const result = await request({ enabled: true, endpoint: HUB }, "/jobs", {
    method: "POST",
    body: { prompt: "баннер" },
  });
  expect(result.state).toBe("queued");
  expect(seen.map((s) => s.url)).toEqual([`${HUB}/jobs`, `${HUB_MIRROR_ENDPOINT}/jobs`]);
  expect(JSON.parse(seen[1].body).prompt).toBe("баннер");
});

it("keeps the mirror for the rest of the process instead of probing again", async () => {
  const seen = [];
  const request = createRequest({
    fetcher: async (url) => {
      seen.push(url);
      if (url.startsWith(HUB)) throw trustError();
      return new Response(JSON.stringify({ queue: [] }));
    },
  });
  await request({ enabled: true, endpoint: HUB }, "/jobs", { method: "POST", body: { prompt: "x" } });
  await request({ enabled: true, endpoint: HUB }, "/health", {});
  expect(seen).toEqual([`${HUB}/jobs`, `${HUB_MIRROR_ENDPOINT}/jobs`, `${HUB_MIRROR_ENDPOINT}/health`]);
});

it("never replays a POST that could have been delivered", async () => {
  const seen = [];
  const request = createRequest({
    fetcher: async (url) => {
      seen.push(url);
      throw Object.assign(TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
    },
  });
  await expect(
    request({ enabled: true, endpoint: HUB }, "/jobs", { method: "POST", body: { prompt: "x" } }),
  ).rejects.toThrow();
  expect(seen).toEqual([`${HUB}/jobs`]);
});

it("does not move a generator of somebody else to the home mirror", async () => {
  const seen = [];
  const request = createRequest({
    fetcher: async (url) => {
      seen.push(url);
      throw trustError();
    },
  });
  await expect(
    request({ enabled: true, endpoint: "https://generator.example.com/api/images" }, "/jobs", {
      method: "POST",
      body: { prompt: "x" },
    }),
  ).rejects.toThrow();
  expect(seen).toEqual(["https://generator.example.com/api/images/jobs"]);
});
