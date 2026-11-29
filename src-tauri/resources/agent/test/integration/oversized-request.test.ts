import { afterEach, expect, it } from "vitest";
import { fauxAssistantMessage, fauxToolCall } from "../../src/sdk/testing.ts";
import { harness, newSession, promptCommand, stream, type Harness } from "../helpers.ts";

let h: Harness;
afterEach(async () => { await h?.stop(); });
const terminal = ["completed", "failed", "rejected", "cancelled"];
const proxyError = "413 <html><h1>Request Entity Too Large</h1></html>";
const refuse = (errorMessage = proxyError) => fauxAssistantMessage("", { stopReason: "error", errorMessage });

async function setup() {
  h = await harness();
  h.runtime.saveSettings({ ...h.runtime.settings(), compaction: { enabled: false } });
  const dir = h.project("proxy-limit");
  const sid = await newSession(h, dir, { permission: [{ permission: "*", pattern: "*", action: "allow" }] });
  return { dir, sid };
}

it("recovers a terminal provider 413 once and keeps earlier chat messages available", async () => {
  const { dir, sid } = await setup();
  h.scripted.setResponses([fauxAssistantMessage("answer to earlier turn")]);
  await h.command(promptCommand(h, "earlier", sid, dir, "earlier context"));
  await h.waitReceipt("earlier", terminal);

  const client = stream(h, `directory=${encodeURIComponent(dir)}`);
  await client.hello;
  const calls = h.scripted.calls();
  h.scripted.setResponses([refuse(), async ({ messages }) => {
    expect(JSON.stringify(messages)).toContain("current request");
    expect(JSON.stringify(messages)).not.toContain("earlier context");
    return fauxAssistantMessage("recovered answer");
  }]);
  await h.command(promptCommand(h, "recover", sid, dir, "current request"));
  expect(await h.waitReceipt("recover", terminal)).toMatchObject({ state: "completed", error: null });
  const outcome = await client.waitFor(e => e.event.type === "session.outcome");
  expect(outcome.event.properties).toMatchObject({ commandID: "recover", state: "completed", reason: "answered" });
  const idle = await client.waitFor(e => e.event.type === "session.idle");
  expect(idle.seq).toBeGreaterThan(outcome.seq);
  expect(client.events.filter(e => e.event.type === "session.outcome")).toHaveLength(1);
  expect(h.scripted.calls() - calls).toBe(2);
  const { body } = await h.request("GET", `/sessions/${sid}/messages`);
  expect(JSON.stringify(body)).toContain("earlier context");
  expect(JSON.stringify(body)).toContain("recovered answer");
});

it.each([proxyError, "payload too large", "maximum context length exceeded"])(
  "keeps a repeated size error failed without a third dispatch (%s)", async error => {
    const { dir, sid } = await setup();
    h.scripted.setResponses([refuse(error), refuse(error), fauxAssistantMessage("never requested")]);
    await h.command(promptCommand(h, "too-large", sid, dir, "current request"));
    expect(await h.waitReceipt("too-large", terminal)).toMatchObject({ state: "failed", error });
    expect(h.scripted.calls()).toBe(2);
  },
);

it("does not restart a turn that already reached a tool before the refusal", async () => {
  const { dir, sid } = await setup();
  h.scripted.setResponses([
    fauxAssistantMessage([fauxToolCall("read", { path: "missing.txt" })], { stopReason: "toolUse" }),
    refuse(),
    fauxAssistantMessage("never requested"),
  ]);
  await h.command(promptCommand(h, "tool-then-413", sid, dir, "read and report"));
  expect(await h.waitReceipt("tool-then-413", terminal)).toMatchObject({ state: "failed", error: proxyError });
  expect(h.scripted.calls()).toBe(2);
});
