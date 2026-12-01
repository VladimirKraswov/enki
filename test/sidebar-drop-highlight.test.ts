// Владелец попросил не подсвечивать целые блоки боковой панели во время
// перетаскивания: закрашенный «жёлтый квадрат с голубым фоном» был непонятным
// состоянием, а после сброса ещё и залипал. Перетаскивание остаётся рабочим,
// громкого выделения блоков — нет.
import { expect, it } from "vitest";
import { readFileSync } from "node:fs";

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const sidebar = readFileSync(new URL("../src/components/Sidebar.tsx", import.meta.url), "utf8");
const drag = readFileSync(new URL("../src/chat/sessionDrag.ts", import.meta.url), "utf8");

it("не рисует закрашенную рамку вокруг блоков при перетаскивании", () => {
  expect(css).not.toMatch(/\[data-session-drop-active\]/);
  expect(css).not.toMatch(/rgba\(107, *138, *253/);
  expect(sidebar).not.toMatch(/data-session-drop-active/);
});

it("но оставляет сами зоны сброса и курсор перетаскивания", () => {
  expect(sidebar).toMatch(/\[SESSION_DROP_ATTRIBUTE\]: dir/);
  expect(sidebar).toMatch(/\[SESSION_DROP_ATTRIBUTE\]: "recent"/);
  expect(css).toMatch(/body\[data-session-dragging\][^{]*\{ *cursor: grabbing; *\}/);
});

it("после жеста просит снять подсветку, а не оставляет её", () => {
  expect(drag).toMatch(/const target = hover\(event\);\s*[\s\S]{0,400}?options\.onHover\(undefined\);\s*if \(target\) options\.onDrop/);
});
