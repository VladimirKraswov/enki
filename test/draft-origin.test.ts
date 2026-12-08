import { expect, it } from 'vitest';
import { appendDictationRange, editDictationRanges, trackDraftEdits } from '../src/voice/draftOrigin';

it('tracks only the spoken span across typed additions before and after it', () => {
    const original = 'Черновик: голосовой фрагмент';
    const ranges = appendDictationRange(undefined, 'Черновик:', 'голосовой фрагмент');
    expect(ranges).toEqual([[10, original.length]]);
    const changed = '/path ' + original;
    const shifted = editDictationRanges(original, changed, ranges);
    expect(shifted.map(([a, b]) => changed.slice(a, b))).toEqual(['голосовой фрагмент']);
    expect(editDictationRanges(changed, changed + ' 8080', shifted)).toEqual(shifted);
    expect(editDictationRanges(changed, '/path Черновик: ручной текст', shifted)).toEqual([]);
});

it('clears removed drafts without affecting a neighboring chat; empty speech has no origin', () => {
    const neighbors = { a: [[0, 3]] as const, b: [[0, 3]] as const };
    expect(trackDraftEdits(neighbors, { a: 'abc', b: 'abc' }, { b: 'abc' })).toEqual({ b: [[0, 3]] });
    expect(appendDictationRange(undefined, '', ' ')).toEqual([]);
});
