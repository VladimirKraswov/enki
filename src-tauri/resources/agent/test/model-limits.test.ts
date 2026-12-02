import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { declaredLimits, limitProvenance } from "../src/models/limits.ts";
import { modelInfo } from "../src/models/catalog.ts";

const model = (id: string, contextWindow: number, maxTokens: number) => ({
  id, name: id, provider: "kz-codex", api: "openai-responses", baseUrl: "https://example.invalid",
  reasoning: true, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow, maxTokens,
}) as never;

function file(content: unknown): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "enki-limits-"));
  const target = path.join(directory, "models.json");
  fs.writeFileSync(target, JSON.stringify(content));
  return target;
}

it("reports a limit as the model's own only when models.json states it", () => {
  const limits = declaredLimits(file({ providers: {
    "kz-codex": { models: [{ id: "declared", contextWindow: 400_000, maxTokens: 128_000 }, { id: "silent" }] },
    "local-qwen": { models: [{ id: "qwen38-flash-next", contextWindow: 262_144 }] },
  } }));
  expect(limitProvenance(limits, "kz-codex", "declared")).toEqual({ context: true, output: true });
  expect(limitProvenance(limits, "kz-codex", "silent")).toEqual({ context: false, output: false });
  // A provider the file never mentions is not an owner-declared catalogue:
  // the UI gets no caveat and no invented provenance.
  expect(limitProvenance(limits, "openrouter", "openai/gpt-6-astra")).toBeUndefined();
  // The SDK's fallback pair is what the model object reports, and the DTO keeps
  // that fact next to it instead of presenting 128k as the model's window.
  const fallback = modelInfo(model("silent", 128_000, 16_384), limits);
  expect(fallback.limit).toEqual({ context: 128_000, output: 16_384, contextIsDefault: true, outputIsDefault: true });
  const declared = modelInfo(model("declared", 400_000, 128_000), limits);
  expect(declared.limit).toEqual({ context: 400_000, output: 128_000, contextIsDefault: false, outputIsDefault: false });
  // Built-in catalogues answer for themselves: no flags to explain.
  expect(modelInfo(model("x", 262_144, 16_384)).limit).toEqual({ context: 262_144, output: 16_384 });
});

it("never throws or trusts an unusable owner file", () => {
  expect(declaredLimits(path.join(os.tmpdir(), "absent-" + process.pid, "models.json")).size).toBe(0);
  expect(declaredLimits(file({ providers: { bad: { models: "nope" } } })).size).toBe(0);
  expect(declaredLimits(file({ nope: true })).size).toBe(0);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "enki-limits-bad-"));
  const broken = path.join(directory, "models.json");
  fs.writeFileSync(broken, "{not json");
  expect(declaredLimits(broken).size).toBe(0);
  // Zero and negative numbers are not declared limits: the SDK ignores them too.
  const limits = declaredLimits(file({ providers: { p: { models: [{ id: "m", contextWindow: 0, maxTokens: -1 }] } } }));
  expect(limitProvenance(limits, "p", "m")).toEqual({ context: false, output: false });
});
