// Sound assignments are per event and default to the bundled sound with the same id.
import { expect, it } from "vitest";
import { BUNDLED_SOUNDS, SOUND_EVENTS, resolveEventSound } from "../src/native/sound";

it("has a sound for every notification event", () => {
  const events = SOUND_EVENTS.map(e => e.id).sort();
  const bundled = BUNDLED_SOUNDS.map(s => s.id).sort();
  expect(bundled).toEqual(events);
});

it("resolves the default assignment from the event id", () => {
  expect(resolveEventSound({}, "complete")).toBe("/sounds/complete.wav");
  expect(resolveEventSound({ complete: "attention" }, "complete")).toBe("/sounds/attention.wav");
  expect(resolveEventSound({ complete: "" }, "complete")).toBeNull();
});
