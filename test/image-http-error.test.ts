// A proxy in front of the image service can answer with an HTML page. The chat
// must show a short, actionable sentence instead of raw HTML.
import { expect, it } from "vitest";
import { bounded } from "../src-tauri/resources/shared/image-generation-core.mjs";

it("turns a proxy HTML 413 into a readable, actionable error", async () => {
  const response = new Response("<html><head><title>413 Request Entity Too Large</title></head><body><center>openresty</center></body></html>", { status: 413 });
  await expect(bounded(response as unknown as Response)).rejects.toThrow(/лимита прокси/);
  await expect((async () => { try { await bounded(new Response("<html><b>413 Too Large</b></html>", { status: 413 }) as unknown as Response); } catch (e) { throw e; } })())
    .rejects.not.toThrow(/<html>/);
});

it("keeps a JSON error message", async () => {
  const response = new Response(JSON.stringify({ error: { message: "исходник больше 8 МиБ" } }), { status: 413 });
  await expect(bounded(response as unknown as Response)).rejects.toThrow(/исходник больше 8 МиБ/);
});
