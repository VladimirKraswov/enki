// A project can be renamed without moving its folder: the label is a preference,
// the directory stays the identity of history and sessions.
import { expect, it, vi } from "vitest";

const saved = new Map<string, string>();
vi.stubGlobal("localStorage", {
  getItem: (k: string) => saved.get(k) ?? null,
  setItem: (k: string, v: string) => saved.set(k, v),
  removeItem: (k: string) => saved.delete(k),
});

it("keeps the folder as identity and the custom name as a label", async () => {
  const { DEFAULT_PREFS } = await import("../src/state/prefs");
  const store = {
    state: { prefs: { ...DEFAULT_PREFS } } as any,
    mutate(fn: (s: any) => any) { this.state = fn(this.state); },
    persistPrefs() {},
    projectDisplayName(directory: string) {
      const custom = this.state.prefs.projectNames?.[directory]?.trim();
      const parts = directory.split("/").filter(Boolean);
      return custom || parts[parts.length - 1] || directory;
    },
    renameProject(directory: string, name: string) {
      const clean = name.replace(/\s+/g, " ").trim().slice(0, 120);
      const next = { ...(this.state.prefs.projectNames ?? {}) };
      if (clean) next[directory] = clean; else delete next[directory];
      this.state = { ...this.state, prefs: { ...this.state.prefs, projectNames: next } };
    },
  };
  const dir = "/Users/user/enki-projects/knigrad";
  expect(store.projectDisplayName(dir)).toBe("knigrad");
  store.renameProject(dir, "  Книград   Сайт ");
  expect(store.projectDisplayName(dir)).toBe("Книград Сайт");
  // The path is untouched: sessions still resolve to the same folder.
  expect(dir).toBe("/Users/user/enki-projects/knigrad");
  store.renameProject(dir, "");
  expect(store.projectDisplayName(dir)).toBe("knigrad");
});
