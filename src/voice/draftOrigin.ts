export type DictationRange = readonly [start: number, end: number];
export type DraftOrigins = Record<string, readonly DictationRange[]>;

/** Keep only the spoken characters that survive a contiguous edit. Ambiguous
 * multi-edit replacements are conservative: no newly typed text is marked. */
export function editDictationRanges(before: string, after: string, ranges: readonly DictationRange[]): DictationRange[] {
    if (!after.trim() || !ranges.length) return [];
    if (before === after) return [...ranges];
    let start = 0, suffix = 0;
    while (start < Math.min(before.length, after.length) && before[start] === after[start]) start++;
    while (suffix < Math.min(before.length, after.length) - start && before[before.length - 1 - suffix] === after[after.length - 1 - suffix]) suffix++;
    const oldEnd = before.length - suffix, delta = after.length - before.length;
    // A shared suffix like the final «т» in «фрагмент» → «текст» is not
    // evidence of surviving speech. Don't keep partial words at edit edges.
    const word = (char?: string) => char !== undefined && /[\p{L}\p{N}\p{M}_]/u.test(char);
    let prefixEnd = start, suffixStart = oldEnd;
    while (prefixEnd > 0 && word(before[prefixEnd - 1]) && (word(before[prefixEnd]) || word(after[prefixEnd]))) prefixEnd--;
    while (suffixStart < before.length && word(before[suffixStart]) && (word(before[suffixStart - 1]) || word(after[suffixStart + delta - 1]))) suffixStart++;
    const out: DictationRange[] = [];
    for (const [a, b] of ranges) {
        if (a < prefixEnd && /\S/u.test(after.slice(a, Math.min(b, prefixEnd)))) out.push([a, Math.min(b, prefixEnd)]);
        if (b > suffixStart && /\S/u.test(after.slice(Math.max(a, suffixStart) + delta, b + delta))) out.push([Math.max(a, suffixStart) + delta, b + delta]);
    }
    return out;
}

export function setDraftOrigin(origins: DraftOrigins | undefined, key: string, ranges: readonly DictationRange[]): DraftOrigins {
    const next = { ...origins };
    if (ranges.length) next[key] = ranges;
    else delete next[key];
    return next;
}

export function trackDraftEdits(origins: DraftOrigins, before: Record<string, string>, after: Record<string, string>): DraftOrigins {
    let next = origins;
    for (const key of Object.keys(origins)) {
        if (before[key] !== after[key]) next = setDraftOrigin(next, key, editDictationRanges(before[key] ?? '', after[key] ?? '', origins[key]));
    }
    return next;
}

export function appendDictationRange(ranges: readonly DictationRange[] | undefined, before: string, text: string): readonly DictationRange[] {
    if (!text.trim()) return ranges ?? [];
    const start = before ? before.length + 1 : 0;
    const out: DictationRange[] = [...ranges ?? []];
    if (out.length && out[out.length - 1][1] === before.length) {
        const [first] = out.pop()!;
        out.push([first, start + text.length]);
    } else out.push([start, start + text.length]);
    return out;
}
