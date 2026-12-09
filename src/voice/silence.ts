/** Skip only decoded digital silence. Quiet speech, noise, unsupported codecs
 * and incomplete containers must still use the original, unmodified audio. */
export async function isDigitalSilence(blob: Blob): Promise<boolean> {
    if (typeof OfflineAudioContext !== 'function' || !blob.size || blob.size > 256 * 1024) return false;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
        // Decode at the original capture rate (normally 48 kHz), not ASR rate:
        // downsampling can remove a real signal. Never downmix before checking.
        const decoder = new OfflineAudioContext(1, 1, 48_000);
        const check = blob.arrayBuffer().then(bytes => decoder.decodeAudioData(bytes)).then(audio => {
            if (!audio.length || audio.duration > 17 || !audio.numberOfChannels) return false;
            for (let i = 0; i < audio.numberOfChannels; i++) {
                const samples = audio.getChannelData(i);
                for (let j = 0; j < samples.length; j++) if (samples[j] !== 0) return false;
            }
            return true;
        });
        return await Promise.race([check, new Promise<false>(resolve => { deadline = setTimeout(() => resolve(false), 150); })]);
    } catch { return false; }
    finally { clearTimeout(deadline); }
}
