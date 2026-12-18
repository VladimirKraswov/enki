// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { SegmentedCapture } from '../src/voice/capture';
import { defaultAsr } from '../src/voice/asr';
import type { DictationSegment, DictationStorage } from '../src/voice/journal';

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

function fixture(context:AudioContext|null=null) {
  vi.useFakeTimers();
  class Track extends EventTarget {
    readyState = 'live'; muted = false; enabled = true;
    stop = vi.fn();
    mute(value: boolean) { this.muted = value; this.dispatchEvent(new Event(value ? 'mute' : 'unmute')); }
  }
  const track = new Track();
  let recorder!: Recorder;
  class Recorder {
    static isTypeSupported() { return true; }
    state = 'inactive'; mimeType = 'audio/mp4';
    ondataavailable?: (event: { data: Blob }) => void;
    onstop?: () => void;
    constructor() { recorder = this; }
    start() { this.state = 'recording'; }
    data(data: Blob) { this.ondataavailable?.({ data }); }
    stop() {
      this.state = 'inactive';
      // WebKit delivers the last encoded chunk asynchronously after stop().
      setTimeout(() => {
        if (!track.stop.mock.calls.length) this.data(new Blob(['последнее слово']));
        this.onstop?.();
      }, 80);
    }
  }
  vi.stubGlobal('MediaRecorder', Recorder);
  const put = vi.fn(async (_: DictationSegment) => {});
  const ready = vi.fn(), interrupted = vi.fn(), stopped = vi.fn();
  const storage = { put } as unknown as DictationStorage;
  const capture = new SegmentedCapture({ getTracks: () => [track] } as unknown as MediaStream, context, storage, 'test', 'draft', defaultAsr,
    { ready, interrupted, stopped, progress() {}, segmentReady() {}, error: message => { throw Error(message); } });
  capture.start();
  return { capture, put, track, recorder, ready, interrupted, stopped };
}

it('does not invite speech from a container header or three seconds of silent Bluetooth startup',async()=>{
  let signal=false;
  const f=fixture({state:'running',close:async()=>{},createMediaStreamSource:()=>({connect(){}}),createAnalyser:()=>({
    getByteTimeDomainData:(v:Uint8Array)=>v.fill(128),
    getFloatTimeDomainData:(v:Float32Array)=>{for(let i=0;i<v.length;i++)v[i]=signal?(i%2?0.0001:-0.0001):0;},
  })} as unknown as AudioContext);
  f.recorder.data(new Blob(['header']));
  await vi.advanceTimersByTimeAsync(3000);expect(f.ready).not.toHaveBeenCalled();
  signal=true;await vi.advanceTimersByTimeAsync(200);expect(f.ready).not.toHaveBeenCalled();
  f.recorder.data(new Blob(['input']));await vi.advanceTimersByTimeAsync(1);
  expect(f.ready).toHaveBeenCalledOnce();
  f.track.mute(true);f.track.mute(false);signal=false;f.recorder.data(new Blob(['silence']));
  await vi.advanceTimersByTimeAsync(500);expect(f.ready).toHaveBeenCalledOnce();
  const end=f.capture.finish();await vi.advanceTimersByTimeAsync(100);await end;
});

it('does not turn ready on from a pre-mute checkpoint that commits after unmute', async () => {
  const f = fixture();
  let commit!: () => void;
  f.put.mockImplementationOnce(() => new Promise<void>(resolve => { commit = resolve; }));
  f.recorder.data(new Blob(['старый блок']));
  await vi.advanceTimersByTimeAsync(1);
  f.track.mute(true); f.track.mute(false); commit();
  await vi.advanceTimersByTimeAsync(60);
  expect(f.ready).not.toHaveBeenCalled();
  f.recorder.data(new Blob(['новый блок']));
  await vi.advanceTimersByTimeAsync(0);
  expect(f.ready).toHaveBeenCalledOnce();
  f.track.mute(true); f.track.mute(false);
  expect(f.interrupted).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(80);
  expect(f.ready).toHaveBeenCalledOnce();
  f.recorder.data(new Blob(['следующий блок']));
  await vi.advanceTimersByTimeAsync(0);
  expect(f.ready).toHaveBeenCalledTimes(2);
  const done = f.capture.finish();
  await vi.advanceTimersByTimeAsync(500); await done;
});

it('protects a very short utterance stopped before the first checkpoint',async()=>{
  const f=fixture();await vi.advanceTimersByTimeAsync(350);
  const done=f.capture.finish({preserveTail:true});
  await vi.advanceTimersByTimeAsync(499);expect(f.recorder.state).toBe('recording');
  f.recorder.data(new Blob(['услышал']));
  await vi.advanceTimersByTimeAsync(81);await done;
  expect(f.put.mock.lastCall?.[0].parts).toHaveLength(2);
  expect(f.track.stop).toHaveBeenCalledOnce();
});
it('keeps recording briefly on manual stop and keeps the track live until the last container data arrives', async () => {
  const f = fixture();
  await vi.advanceTimersByTimeAsync(1000);
  const first = new Blob(['первое слово']);
  f.recorder.data(first);
  await vi.advanceTimersByTimeAsync(0);
  expect(f.ready).toHaveBeenCalledOnce();
  const done = f.capture.finish({ preserveTail: true });
  expect(f.capture.finish()).toBe(done);
  await vi.advanceTimersByTimeAsync(499);
  expect(f.recorder.state).toBe('recording');
  expect(f.track.stop).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(f.recorder.state).toBe('inactive');
  expect(f.track.stop).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(80); await done;
  expect(f.track.stop).toHaveBeenCalledOnce();
  expect(f.stopped).toHaveBeenCalledOnce();
  expect(f.put.mock.lastCall?.[0]).toMatchObject({ complete: true, parts: [first, expect.any(Blob)] });
});
