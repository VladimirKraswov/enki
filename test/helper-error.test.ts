// @vitest-environment jsdom
import { expect, it, vi, afterEach } from "vitest";
import { helperHealth, DEFAULT_HELPER_ENDPOINT } from "../src/attachments/helper";

afterEach(() => vi.unstubAllGlobals());

// Помощник принимает файлы на 127.0.0.1 — SSH-туннель к нему неприменим (в docs
// от старой формулировки про туннель уже отказались), поэтому проверка говорит
// про реальные причины: запуск помощника и наличие ffmpeg.
it("explains a helper outage instead of the raw WebKit 'Load failed'", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("Load failed"); }));
  const message = await helperHealth(DEFAULT_HELPER_ENDPOINT).catch((error: Error) => error.message);
  expect(message).toMatch(/не отвечает \(http:\/\/127\.0\.0\.1/);
  expect(message).toMatch(/Файл остался/);
  expect(message).toMatch(/Файлы и медиа/);
  expect(message).toMatch(/ffmpeg/);
  expect(message).not.toMatch(/SSH|Load failed/);
});

it("keeps the helper's own HTTP error message", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 503, json: async () => ({ error: "Очередь занята" }) })));
  await expect(helperHealth(DEFAULT_HELPER_ENDPOINT)).rejects.toThrow("Помощник: Очередь занята");
});
