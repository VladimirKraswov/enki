// Dictation and the running agent are separate operations with separate stops.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8");
const composer = read("../src/components/Composer.tsx");
const voice = read("../src/components/VoiceInput.tsx");
const css = read("../src/styles.css");

it("keeps the agent stop visible during dictation without conflating the two actions", () => {
  expect(composer).toContain('{((running && session) || s.ui.sending) && (');
  expect(composer).toContain('aria-label={running ? "Остановить сессию" : "Отменить подготовку"}');
  expect(css).toContain('.composer-voice-active .composer-actions > :not(.voice-control):not(.stop-btn) { display: none; }');
});

it("uses a distinct, explicitly named stop for dictation", () => {
  expect(voice).toContain('className="voice-finish voice-stop icon-btn"');
  expect(voice).toContain('aria-label="Остановить диктовку"');
  expect(css).toContain('.voice-recording .voice-stop { background: var(--err); color: #fff; }');
});
