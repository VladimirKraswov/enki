// Docs drift is a real defect here: docs/SETTINGS.md described «Сервисы помощника»
// as a CPU container reached through an SSH tunnel for months after that container
// was deleted and the helper moved into the app, and two settings tabs were simply
// never written down. The settings list is the only place that knows which tabs
// exist, so it is compared against the document that is supposed to explain them.
import fs from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";

const SCREEN = path.resolve("src/components/SettingsScreen.tsx");
const DOC = path.resolve("docs/SETTINGS.md");

it("every settings tab is documented in docs/SETTINGS.md", async () => {
  const [source, doc] = await Promise.all([fs.readFile(SCREEN, "utf8"), fs.readFile(DOC, "utf8")]);
  const titles = [...source.matchAll(/\{ id: "([a-z0-9-]+)", title: "([^"]+)", group: "/g)]
    .map((match) => ({ id: match[1], title: match[2] }));
  expect(titles.length).toBeGreaterThan(10);
  const undocumented = titles.filter(({ title }) => !doc.includes(title));
  expect(undocumented, `вкладки без описания: ${undocumented.map((tab) => `${tab.id} «${tab.title}»`).join(", ")}`).toEqual([]);
});

it("does not describe the removed helper tunnel as current", async () => {
  const doc = await fs.readFile(DOC, "utf8");
  // The old wording was «локальный адрес CPU-контейнера CT205 через SSH-туннель»;
  // the helper now runs inside the application (docs/ATTACHMENTS.md).
  expect(doc).not.toMatch(/через SSH-туннель/);
  expect(doc).toMatch(/CT205[^\n]*удален|CT205[^\n]*удалён/);
});
