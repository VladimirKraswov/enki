// "Изменено 171 файлов +0 −0" was a lie: the counts were unknown, not zero.
import { expect, it } from "vitest";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../src/components/Composer.tsx", import.meta.url), "utf8");

it("does not print zero line counts when the volume is unknown", () => {
  // Only files with a real number are summed…
  expect(source).toMatch(/measured\s*=\s*files\.filter\(file => typeof \(file\.additionsTotal \?\? file\.additions\) === "number"\)/);
  // …and the numbers render only when such files exist.
  expect(source).toMatch(/\{measured\.length > 0 && <> <span>\+/);
  // The accessible name says honestly that the volume is unknown.
  expect(source).toMatch(/объём строк неизвестен/);
});
