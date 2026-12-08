// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { SegmentedCapture } from "../src/voice/capture";
import type { DictationSegment, DictationStorage } from "../src/voice/journal";

const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

it("waits for an unmuted checkpoint and keeps speech at the ready signal in the same recording", async () => {
  vi.useFakeTimers();
  const recorders: FakeRecorder[] = [];
  class FakeRecorder {
    static isTypeSupported() { return true; }
    state: "inactive" | "recording" = "inactive";
    mimeType = "audio/webm";
    ondataavailable?: (event: { data: Blob }) => void;
    onstop?: () => void;
    start() { this.state = "recording"; recorders.push(this); }
    stop() { this.state = "inactive"; this.onstop?.(); }
    data(blob: Blob) { this.ondataavailable?.({data: blob}); }
  }
  vi.stubGlobal("MediaRecorder", FakeRecorder);
  let resolveCheckpoint!: () => void;
  const put = vi.fn(async (_segment: DictationSegment) => undefined);
  const track = {readyState: "live", muted: true, stop: vi.fn()};
  const stream = {getTracks: () => [track]} as unknown as MediaStream;
  const heard = new Blob(["начало фразы"]);
  const ready = vi.fn(() => recorders[0].data(heard));
  const capture = new SegmentedCapture(stream, null, {put} as unknown as DictationStorage, "workspace", "draft", {} as never, {
    ready, progress() {}, segmentReady() {}, stopped() {}, error(message) { throw new Error(message); },
  });
  capture.start();
  const [recorder] = recorders;
  const muted = new Blob(["muted-data"]);
  recorder.data(muted);
  await settle();
  track.muted = false;
  await vi.advanceTimersByTimeAsync(100);
  expect(ready).not.toHaveBeenCalled();
  recorder.data(new Blob());
  expect(put).toHaveBeenCalledTimes(1);
  const checkpoint = new Blob(["active-data"]);
  put.mockImplementationOnce(() => new Promise<void>(resolve => { resolveCheckpoint = resolve; }));
  recorder.data(checkpoint);
  await settle();
  expect(ready).not.toHaveBeenCalled();
  resolveCheckpoint();
  await settle();
  expect(ready).toHaveBeenCalledOnce();
  expect(recorders).toEqual([recorder]);
  await vi.advanceTimersByTimeAsync(500);
  await capture.finish();
  expect(put.mock.lastCall?.[0]).toMatchObject({sequence: 0, complete: true, parts: [muted, checkpoint, heard]});
  expect(track.stop).toHaveBeenCalledOnce();
});
