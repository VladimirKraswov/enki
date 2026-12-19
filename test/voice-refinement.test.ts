import { expect, it, vi } from 'vitest';
import { refineSeam, seamWave } from '../src/voice/refinement';
import { TranscriptionQueue } from '../src/voice/transcriptionQueue';
import { defaultAsr } from '../src/voice/asr';
import type { DictationSegment } from '../src/voice/journal';

const left = 'Давайте вместе проверим работу систе';
const right = 'и запишем результат';
const joined = 'проверим работу системы и запишем результат. Окей.';
const original = `${left} ${right}`;
const corrected = 'Давайте вместе проверим работу системы и запишем результат';

it('does not lose a negation when a shorter second pass misses a word',()=>{
    expect(refineSeam('Мы договорились не удалять','важные файлы проекта','Мы договорились удалять важные файлы проекта')).toBeUndefined();
});
it('corrects an acoustic seam, but never adds the unanchored trailing okay', () => {
    expect(refineSeam(left, right, joined)).toBe(corrected);
    expect(refineSeam(left, '', joined)).toBeUndefined();
    expect(refineSeam(left + ' 8080', right, joined)).toBeUndefined();
    expect(refineSeam(left, right, 'проверим работу проверим работу системы и запишем')).toBeUndefined();
});

it('repairs the false start observed with GigaAM v4 on a real cut audio fixture', () => {
    expect(refineSeam('Давайте вместе проверим работу системы и запишем.',
        'Мы запишем результат, пока все участники ещё на связи, затем отправим отчёт в общий чат.',
        'Давайте вместе проверим работу системы и запишем результат, пока все участники ещё'))
        .toBe('Давайте вместе проверим работу системы и запишем результат, пока все участники ещё на связи, затем отправим отчёт в общий чат.');
});

it('uses one copy of the shared samples and generates a bounded mono WAV', async () => {
    const a = new Float32Array(16000 * 5).fill(0.2);
    const b = new Float32Array(16000 * 5).fill(0.4);
    a.fill(0.9, a.length - 11200);
    const view = new DataView(await seamWave(a, b, 700)!.arrayBuffer());
    expect(view.getUint32(24, true)).toBe(16000);
    expect(view.getUint32(40, true)).toBe(6 * 16000 * 2);
    expect(view.getInt16(44 + (48000 - 1) * 2, true)).toBe(6553);
    expect(view.getInt16(44 + 48000 * 2, true)).toBe(13106);
    expect(seamWave(a, b, NaN)).toBeUndefined();
});

function harness() {
    const records = new Map<string, DictationSegment>();
    let draft = '';
    const storage = { ready: async () => {}, list: async () => [...records.values()],
        put: async (s: DictationSegment) => { records.set(s.id, s); }, remove: async (id: string) => { records.delete(id); } };
    const twice = vi.fn().mockResolvedValueOnce(left).mockResolvedValueOnce(right).mockResolvedValue('свежая речь');
    let resolve!: (text: string) => void;
    const seam = vi.fn(() => new Promise<string>(r => { resolve = r; }));
    const refine = vi.fn((_s, expected, replacement) => { if (draft === expected) draft = replacement; });
    const queue = new TranscriptionQueue(storage, 'test', {
        tail: () => draft, append: (_, text) => { draft = [draft, text].filter(Boolean).join(' '); }, refine,
    }, () => {}, twice, seam);
    queue.beginCapture();
    return { queue, refine, seam, resolve: () => resolve(joined), setDraft: (text: string) => { draft = text; }, draft: () => draft,
        feed: async (sequence: number, overlap = sequence > 0) => {
            const segment = { id: String(sequence), group: 'capture', scope: 'test', workspace: 'w', draft: 'd', created: 1,
                sequence, overlap, overlapMs: 700, settings: defaultAsr, complete: true, mime: 'audio/webm', parts: [new Blob(['audio'])] };
            await storage.put(segment); await queue.drain();
        }, twice };
}

it('publishes both first-pass fragments before automatically revising a forced seam', async () => {
    const h = harness(); await h.feed(0); await h.feed(1);
    expect(h.draft()).toBe(original);
    expect(h.seam).toHaveBeenCalledOnce();
    h.queue.endCapture();
    h.resolve(); await vi.waitFor(() => expect(h.draft()).toBe(corrected));
});

it('does not refine pauses, user edits, sent drafts or closed chats', async () => {
    const pause = harness(); await pause.feed(0); await pause.feed(1, false);
    expect(pause.seam).not.toHaveBeenCalled();
    for (const variant of ['edit', 'send', 'close']) {
        const h = harness(); await h.feed(0); await h.feed(1);
        if (variant === 'close') h.queue.dispose(); else h.setDraft(variant === 'send' ? '' : 'ручная правка');
        h.resolve(); await Promise.resolve();
        expect(h.refine).not.toHaveBeenCalled();
    }
});

it('does not wait for a background correction before delivering new speech', async () => {
    const h = harness(); await h.feed(0); await h.feed(1); await h.feed(2);
    expect(h.twice).toHaveBeenCalledTimes(3);
    expect(h.draft()).toBe(`${original} свежая речь`);
    h.resolve(); await Promise.resolve();
    expect(h.refine).not.toHaveBeenCalled();
});
