import { afterEach, expect, it, vi } from 'vitest';
import { isDigitalSilence } from '../src/voice/silence';

const audio = new Blob([new Uint8Array(32)], { type: 'audio/mp4' });
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
const setDecoder = (decode: () => Promise<unknown>) => vi.stubGlobal('OfflineAudioContext', class { decodeAudioData = decode; });
const decoded = (channels: number[][]) => ({ length: channels[0].length, duration: 1, numberOfChannels: channels.length,
    getChannelData: (channel: number) => Float32Array.from(channels[channel]) });

it('only excludes literal silence, including all channels and the last sample', async () => {
    setDecoder(async () => decoded([[0, -0], [0, 0]]));
    expect(await isDigitalSilence(audio)).toBe(true);
    setDecoder(async () => decoded([[0, 0], [0, 1e-9]]));
    expect(await isDigitalSilence(audio)).toBe(false);
});
it('preserves original audio when decoding is unsupported or stalls', async () => {
    setDecoder(async () => { throw new Error('missing codec'); });
    expect(await isDigitalSilence(audio)).toBe(false);
    vi.useFakeTimers();
    setDecoder(() => new Promise(() => {}));
    const check = isDigitalSilence(audio);
    await vi.advanceTimersByTimeAsync(150);
    expect(await check).toBe(false);
});
