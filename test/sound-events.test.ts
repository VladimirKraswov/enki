// Sound assignments are per event and default to the bundled sound with the same id.
import { readFileSync } from "node:fs";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, expect, it, vi } from "vitest";
import { BUNDLED_SOUNDS, SOUND_EVENTS, resolveEventSound, saveEventSoundFile } from "../src/native/sound";

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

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

it("resolves a stored audio upload to the event's own blob and leaves old paths silent", () => {
  expect(resolveEventSound({ complete: "upload:done.wav" }, "complete")).toBe("upload:complete");
  expect(resolveEventSound({ attention: "upload:done.wav" }, "attention")).toBe("upload:attention");
  expect(resolveEventSound({ complete: "custom:/old/location/done.wav" }, "complete")).toBeNull();
});

it("reopens the audio from the profile database after a module reload, with its original bytes", async () => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("window", {});
  const play = vi.fn(async () => {});
  vi.stubGlobal("Audio", class { src = ""; play = play; });
  const create = vi.spyOn(URL, "createObjectURL");
  const revoke = vi.spyOn(URL, "revokeObjectURL");
  const fixture = readFileSync(new URL("../public/sounds/complete.wav", import.meta.url));
  const assignment = await saveEventSoundFile("attention", new File([fixture], "мой звук.WAV"));
  expect(assignment).toBe("upload:мой звук.WAV");
  vi.resetModules();
  const { playSoundSource } = await import("../src/native/sound");
  await playSoundSource(resolveEventSound({ attention: assignment }, "attention"));
  const blob = create.mock.calls[0][0];
  expect(blob.type).toBe("audio/wav");
  expect(Buffer.from(await blob.arrayBuffer())).toEqual(fixture);
  expect(play).toHaveBeenCalledOnce();
  await playSoundSource("/sounds/complete.wav");
  expect(revoke).toHaveBeenCalledWith(create.mock.results[0].value);
  await expect(playSoundSource("upload:timer")).rejects.toThrow("Выберите его снова");
});

it("rejects unsupported, empty and oversized files before touching storage", async () => {
  vi.stubGlobal("indexedDB", undefined);
  await expect(saveEventSoundFile("error", new File(["x"], "file.exe"))).rejects.toThrow("Формат");
  await expect(saveEventSoundFile("error", new File([], "empty.wav"))).rejects.toThrow("2 МБ");
  await expect(saveEventSoundFile("error", new File([new Uint8Array(2 * 1024 * 1024 + 1)], "long.mp3"))).rejects.toThrow("2 МБ");
});
