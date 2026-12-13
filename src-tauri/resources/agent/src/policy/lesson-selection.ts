// Local-only retrieval: never use tool output, sibling chats or a second inference.
// Input order is newest first, also the tie-breaker for equal scores.
const common = new Set('проверь проверить нужно надо сделай пожалуйста проект проекта enki после перед когда если только этот чтобы можно который работает почему ошибка исправь используй через вместо всегда сначала with this that from check please error should'.split(' '));
function terms(text: string): Set<string> {
  const words = text.toLowerCase().replaceAll('ё', 'е').match(/[\p{L}\p{N}_]+/gu) ?? [];
  return new Set(words.filter(w => w.length >= 3 && /\p{L}/u.test(w) && !common.has(w))
    .map(w => /^[а-я]{7,}$/.test(w) ? w.replace(/(?:ами|ями|ого|ому|ов|ах|ях|ой|ом|ам|ия|ие|ии|ую|ые|ый|ая|[аяуыиео])$/u, '') : w));
}

export function localLessonTexts(prompt: string, lessons: readonly { text: string }[]): string[] {
  const query = terms(prompt.slice(0, 4096));
  if (!query.size) return [];
  const candidates = lessons.map(({ text }) => {
    let score = 0;
    for (const word of terms(text)) {
      if (query.has(word)) score += /[_0-9]/.test(word) ? 3 : word.length >= 6 ? 2 : 1;
    }
    return { text, score };
  });
  return candidates.filter(item => item.score >= 2).sort((a, b) => b.score - a.score)
    .slice(0, 2).map(item => item.text);
}
