import { defaultAsr, transcribeAudio } from './asr';
import type { DictationSegment } from './journal';

const words = (text: string) => [...text.matchAll(/[\p{L}\p{N}]+/gu)];
const normalized = (w: RegExpMatchArray) => w[0].toLowerCase();

/** Replace only the small strip bracketed by unique, unchanged acoustic anchors.
 * If a number, identifier or Latin text could change, keep the original. */
export function refineSeam(left: string, right: string, joined: string): string | undefined {
    const a = words(left), b = words(right), c = words(joined);
    const find = (anchor: RegExpMatchArray[]) => c.flatMap((_, i) =>
        anchor.every((w, j) => c[i + j] && normalized(w) === normalized(c[i + j])) ? [i] : []);
    const wordKey = (text: string) => words(text).map(normalized).join(' ');
    const candidates = new Map<string, { text: string; rightAnchor: number }>();
    for (let end = a.length - 1; end >= Math.max(2, a.length - 3); end--) {
        const l = find(a.slice(end - 2, end));
        if (l.length !== 1) continue;
        for (let start = 0; start <= 3 && start + 2 <= b.length; start++) {
            const r = find(b.slice(start, start + 2));
            if (r.length !== 1 || r[0] < l[0] + 2 || r[0] - l[0] > 8) continue;
            const offsetAfter = (w: RegExpMatchArray) => w.index! + w[0].length;
            const leftEnd = offsetAfter(a[end - 1]), rightStart = b[start].index!;
            const original = left.slice(leftEnd) + ' ' + right.slice(0, rightStart);
            const replacement = joined.slice(offsetAfter(c[l[0] + 1]), c[r[0]].index!);
            if (/[\p{N}a-z@_]/iu.test(original + replacement)) continue;
            // Do not erase a spoken strip or rewrite mere punctuation/casing.
            const before = words(original).map(normalized), after = words(replacement).map(normalized);
            if (!after.length || Math.abs(before.length - after.length) > 2) continue;
            // A second hypothesis must not delete unique words (especially negation).
            // A shorter strip is allowed only for a repeated overlap with a shared word.
            if (after.length < before.length && !before.some((word,i)=>before.indexOf(word)!==i && after.includes(word))) continue;
            if (['не','ни','нет','без'].some(w=>before.filter(v=>v===w).length>after.filter(v=>v===w).length)) continue;
            const value = left.slice(0, leftEnd) + replacement + right.slice(rightStart);
            const key = wordKey(value);
            // Same lexical alignment can be bracketed at different words.
            // Prefer the variant that carries casing from the continuous audio
            // across the seam, not the isolated right fragment's initial cap.
            if (!candidates.has(key) || candidates.get(key)!.rightAnchor < start)
                candidates.set(key, { text: value, rightAnchor: start });
        }
    }
    // Competing alignments are not trustworthy. Preserve the initial result.
    if (candidates.size !== 1) return;
    const [[key, next]] = candidates;
    if (key !== wordKey(left + ' ' + right)) return next.text;
}

const RATE = 16000;
const EDGE = RATE * 3;
export function seamWave(left: Float32Array, right: Float32Array, overlapMs: number): Blob | undefined {
    const overlap = Math.round(overlapMs * RATE / 1000);
    if (!Number.isFinite(overlap) || overlap < 0 || overlap > RATE * 1.2 || right.length < RATE * 0.5) return;
    const end = left.length - overlap;
    if (end < RATE * 0.5) return;
    const parts = [left.subarray(Math.max(0, end - EDGE), end), right.subarray(0, EDGE)];
    const count = parts[0].length + parts[1].length;
    const pcm = new DataView(new ArrayBuffer(44 + count * 2));
    const tag = (offset: number, value: string) => [...value].forEach((c, i) => pcm.setUint8(offset + i, c.charCodeAt(0)));
    tag(0, 'RIFF'); pcm.setUint32(4, 36 + count * 2, true); tag(8, 'WAVE'); tag(12, 'fmt ');
    pcm.setUint32(16, 16, true); pcm.setUint16(20, 1, true); pcm.setUint16(22, 1, true);
    pcm.setUint32(24, RATE, true); pcm.setUint32(28, RATE * 2, true);
    pcm.setUint16(32, 2, true); pcm.setUint16(34, 16, true); tag(36, 'data'); pcm.setUint32(40, count * 2, true);
    let pos = 44;
    for (const part of parts) for (const v of part) { pcm.setInt16(pos, Math.max(-1, Math.min(1, v)) * 32767, true); pos += 2; }
    return new Blob([pcm.buffer], { type: 'audio/wav' });
}

export function canRefine(segment: DictationSegment): boolean {
    return segment.settings.endpoint === defaultAsr.endpoint && segment.settings.model === defaultAsr.model
        && segment.parts.reduce((sum, part) => sum + part.size, 0) <= 1024 * 1024;
}

export async function transcribeSeam(left: DictationSegment, right: DictationSegment, signal: AbortSignal): Promise<string> {
    if (!canRefine(left) || !canRefine(right) || typeof OfflineAudioContext !== 'function') return '';
    const context = new OfflineAudioContext(1, 1, RATE);
    const decode = async (s: DictationSegment) => context.decodeAudioData(await new Blob(s.parts, { type: s.mime }).arrayBuffer());
    const [a, b] = await Promise.all([decode(left), decode(right)]);
    if (a.sampleRate !== RATE || b.sampleRate !== RATE || a.duration > 25 || b.duration > 25) return '';
    const mono = (buffer: AudioBuffer) => {
        if (buffer.numberOfChannels === 1) return buffer.getChannelData(0);
        const out = new Float32Array(buffer.length);
        for (let n = 0; n < buffer.numberOfChannels; n++) {
            const source = buffer.getChannelData(n);
            for (let i = 0; i < source.length; i++) out[i] += source[i] / buffer.numberOfChannels;
        }
        return out;
    };
    const wav = seamWave(mono(a), mono(b), right.overlapMs ?? NaN);
    if (!wav || signal.aborted) return '';
    return transcribeAudio(wav, right.settings, signal, { allowEmpty: true, refinement: true });
}
