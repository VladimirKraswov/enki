import { afterEach, expect, it } from "vitest";
import { DICTATION_CONTEXT } from "../../src/policy/dictation.ts";
import { fauxAssistantMessage } from "../../src/sdk/testing.ts";
import type { QueueStateDTO } from "../../src/protocol.ts";
import { gate, harness, newSession, promptCommand, type Harness } from "../helpers.ts";

let h: Harness;
afterEach(async () => { await h?.stop(); });

const original = "Проверь /srv/my_app: порт 8080 и скажи, что исправить.";

it("adds guidance only to the model context of the dictated turn, not to visible history or a later typed copy", async () => {
  h = await harness();
  const dir = h.project("dictation"), sid = await newSession(h, dir);
  const seen: string[] = [];
  const response = async (c: { messages: unknown }) => { seen.push(JSON.stringify(c.messages)); return fauxAssistantMessage("Ответ"); };
  h.scripted.setResponses([response, response]);
  await h.command({ id: "dictated", kind: "prompt", sessionID: sid, directory: dir, payload: { model: h.model(),
    parts: [{ type: "text", text: original, metadata: { enkiDictated: true } }],
  } });
  await h.waitReceipt("dictated", ["completed"]);
  await h.command(promptCommand(h, "typed", sid, dir, original));
  await h.waitReceipt("typed", ["completed"]);
  expect(seen[0]).toContain(original);
  expect(seen[0]).toContain(DICTATION_CONTEXT);
  expect(seen[1]).not.toContain(DICTATION_CONTEXT);
  const history = await h.request<{ messages: Array<{ info: { role: string }; parts: Array<{ text?: string }> }> }>("GET", `/sessions/${sid}/messages`);
  expect(history.body.messages.filter(m => m.info.role === "user").map(m => m.parts.map(p => p.text))).toEqual([[original], [original]]);
});

it("stores the flag separately in the queue, drops it on replacement, and passes it through queued steering", async () => {
  h = await harness();
  const dir = h.project("dictation-queue"), sid = await newSession(h, dir);
  const hold = gate(), seen: string[] = [];
  h.scripted.setResponses([
    async c => { seen.push(JSON.stringify(c.messages)); await hold.wait; return fauxAssistantMessage("Первый ответ"); },
    async c => { seen.push(JSON.stringify(c.messages)); return fauxAssistantMessage("Уточнение принято"); },
    async c => { seen.push(JSON.stringify(c.messages)); return fauxAssistantMessage("Ответ на ручной текст"); },
    async c => { seen.push(JSON.stringify(c.messages)); return fauxAssistantMessage("Ответ на запрос из очереди"); },
  ]);
  await h.command(promptCommand(h, "base", sid, dir, "Обычный запрос"));
  await h.waitReceipt("base", ["running"]);
  try {
    const enqueue = (id: string) => h.request<QueueStateDTO>("POST", `/sessions/${sid}/queue`, { id, text: original, dictated: true, parts: [], model: h.model() });
    expect((await enqueue("speech")).body.items[0]).toMatchObject({ dictated: true, text: original });
    await enqueue("edited");
    const edited = await h.request<QueueStateDTO>("PATCH", `/sessions/${sid}/queue/edited`, { text: "Только ручной текст", dictated: false });
    expect(edited.body.items.find(i => i.id === "edited")).not.toHaveProperty("dictated");
    await enqueue("speech-later");
    const queue = await h.request<QueueStateDTO>("GET", `/sessions/${sid}/queue`);
    expect(queue.body.items.find(i => i.id === "speech-later")).toMatchObject({ dictated: true, text: original });
    expect((await h.request("POST", `/sessions/${sid}/queue/speech/steer`, {})).status).toBe(202);
  } finally { hold.open(); }
  await expect.poll(() => seen.length, { timeout: 5000 }).toBe(4);
  expect(seen[0]).not.toContain(DICTATION_CONTEXT);
  expect(seen[1]).toContain(DICTATION_CONTEXT);
  expect(seen[1]).toContain(original);
  expect(seen[2]).not.toContain(DICTATION_CONTEXT);
  expect(seen[3]).toContain(DICTATION_CONTEXT);
});
