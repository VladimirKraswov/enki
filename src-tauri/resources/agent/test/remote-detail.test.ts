import assert from "node:assert/strict";
import { it } from "vitest";
import { fitRemoteDetail, remoteDetail, REMOTE_DETAIL_BUDGET } from "../src/remote/snapshot.ts";
import type { MessageDTO } from "../src/protocol.ts";

function message(id: string, text: string): MessageDTO {
  return { info: { id, sessionID: "session", role: "assistant", time: { created: 1 } }, parts: [{ type: "text", text } as MessageDTO["parts"][number]] };
}
function bytes(value: unknown): number { return Buffer.byteLength(JSON.stringify(value)); }

it("reuses an unchanged transcript and refreshes it when the session is touched", () => {
  let reads = 0;
  const record = { id: "session", directory: "/tmp", title: "Chat", origin: "enki", created: 1, updated: 5 };
  let historyRevision = 0;
  const runtime = {
    catalog: { get: () => record },
    scheduler:{list:()=>({tasks:[]})},
    queue: { state: () => ({ items: [], armed: false }) },
    statuses: () => ({ session: { type: "idle" } }),
    interactions: { pendingQuestions: () => [], pendingPermissions: () => [] },
    registry: { live: () => ({ remotePreview: () => ({historyRevision}), usage: () => ({tokens:250,contextWindow:1000}) }), historyPage: () => { reads++; return { messages: [message("m", "ok")] }; } },
  };
  const first = remoteDetail(runtime as never, "session");
  assert.deepEqual(first.context,{tokens:250,contextWindow:1000});
  remoteDetail(runtime as never, "session");
  assert.equal(reads, 1);
  record.updated = 6;
  remoteDetail(runtime as never, "session");
  assert.equal(reads, 2);
  historyRevision++;
  remoteDetail(runtime as never, "session");
  assert.equal(reads, 3, 'intermediate durable entries must refresh history before the turn settles');
});

it("remote detail keeps live queue and recent messages within the Hub budget", () => {
  const queue = { sessionID: "session", armed: true, pausedReason: null, items: [], corrections: [] };
  const detail = fitRemoteDetail({ session: "session", queue, status: { type: "idle" },
    messages: Array.from({ length: 1000 }, (_, index) => message(`m-${index}`, "x".repeat(20_000))) });
  assert.ok(bytes(detail) <= REMOTE_DETAIL_BUDGET, `detail was ${bytes(detail)} bytes`);
  assert.deepEqual(detail.queue, queue);
  assert.deepEqual(detail.status, { type: "idle" });
  const messages = detail.messages as MessageDTO[];
  assert.ok(messages.length > 0 && messages.length < 1000);
  assert.equal(messages.at(-1)?.info.id, "m-999");
  assert.match(String(detail.historyError), /сокращённый конец/);
});

it("remote detail preserves small history without a truncation warning", () => {
  const detail = fitRemoteDetail({ session: "session", queue: { items: [] }, messages: [message("small", "Обычный ответ")] });
  assert.equal(detail.historyError, undefined);
  assert.equal((detail.messages as MessageDTO[])[0].parts[0].text, "Обычный ответ");
});

it("remote history keeps attachment metadata without resending file bytes", () => {
  const message = {
    info: { id: "files", sessionID: "session", role: "user", time: { created: 1 } },
    parts: [
      { id: "p1", type: "file", mime: "image/png", filename: "screenshot.png", url: "data:image/png;base64," + "A".repeat(300_000) },
      { id: "p2", type: "file", mime: "text/plain", filename: "notes.txt", url: "data:text/plain;base64,QQ==" },
    ],
  } as unknown as MessageDTO;
  const detail = fitRemoteDetail({ session: "session", messages: [message] });
  assert.equal(detail.historyError, undefined);
  const parts = (detail.messages as MessageDTO[])[0].parts;
  assert.deepEqual(parts.map(part => [part.type, part.filename, part.mime, part.url]), [
    ["file", "screenshot.png", "image/png", undefined],
    ["file", "notes.txt", "text/plain", undefined],
  ]);
});

it("pathological history cannot block the live detail envelope", () => {
  const queue = { sessionID: "session", items: [{ id: "current", state: "ready" }] };
  const huge = message("huge", "x".repeat(8_000));
  huge.parts = Array.from({ length: 2000 }, () => ({ type: "text", text: "x".repeat(8_000) } as MessageDTO["parts"][number]));
  const detail = fitRemoteDetail({ session: "session", queue, messages: [huge] });
  assert.ok(bytes(detail) <= REMOTE_DETAIL_BUDGET);
  assert.deepEqual(detail.queue, queue);
  assert.equal((detail.messages as MessageDTO[]).length, 0);
  assert.match(String(detail.historyError), /Актуальные статус и очередь/);
});
