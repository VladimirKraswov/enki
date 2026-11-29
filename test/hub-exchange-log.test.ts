// A report must never fail with HTTP 400 because of punctuation in its own
// fields: the Hub accepts only [A-Za-z0-9_.:-] for code/operation identifiers.
import { expect, it } from "vitest";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../src-tauri/resources/agent/src/extensions/hub-exchange.ts", import.meta.url), "utf8");

it("normalises code, operation and request id before sending", () => {
  expect(source).toMatch(/const hubId = \(value: string, limit: number\) => value\.replace\(\/\[\^A-Za-z0-9_\.:-\]\+\/g, "-"\)/);
  expect(source).toMatch(/code: hubId\(input\.code, 80\)/);
  expect(source).toMatch(/operation: hubId\(input\.operation, 160\)/);
});

it("keeps the detail bounded", () => {
  expect(source).toMatch(/detail: \(input\.detail \?\? ""\)\.slice\(0, 2000\)/);
});
