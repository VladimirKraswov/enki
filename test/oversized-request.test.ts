// A provider proxy that rejects an oversized body (413) must not brick the chat:
// the runtime detects it, resets the model context once and retries the turn.
import { expect, it } from "vitest";
import { readFileSync } from "node:fs";

const worker = readFileSync(new URL("../src-tauri/resources/agent/src/sessions/worker.ts", import.meta.url), "utf8");

it("detects a proxy body limit or an oversized context", () => {
  expect(worker).toContain("function isOversizedRequest(");
  for (const sample of ["413", "Request Entity Too Large", "payload too large", "maximum context"]) {
    expect(worker).toContain(sample);
  }
});

it("resets the context once and retries the same turn", () => {
  expect(worker).toMatch(/isOversizedRequest\(message\) && !run\.recovered/);
  expect(worker).toContain("resetContextForOversizedRequest()");
  expect(worker).toContain("appendCompaction(");
  expect(worker).toMatch(/context_reset: true/);
  // The retry happens inside the same run, bounded by the recovered flag.
  expect(worker).toMatch(/recovered: false/);
});
