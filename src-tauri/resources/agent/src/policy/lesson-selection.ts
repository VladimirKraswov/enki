// Local-only retrieval: never use tool output, sibling chats or a second inference.
// Input order is newest first, also the tie-breaker for equal scores.
const common = new Set('проверь проверить нужно надо сделай пожалуйста проект проекта enki после перед когда если только этот чтобы можно который работает почему ошибка исправь используй через вместо всегда сначала with this that from check please error should'.split(' '));
function terms(text: string): Set<string> {
  const normalized=text.slice(0,4096).normalize('NFKC').replace(/[Ёё]/g,'е');
  const split=normalized.replace(/([a-z])([A-Z])/g,'$1 $2').replaceAll('_',' ');
  const words = (normalized+' '+split).toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
  return new Set(words.filter(w => w.length >= 3 && /\p{L}/u.test(w) && !common.has(w))
    .map(w => /^[а-я]{7,}$/.test(w) ? w.replace(/(?:ами|ями|ого|ому|ов|ах|ях|ой|ом|ам|ия|ие|ии|ую|ые|ый|ая|[аяуыиео])$/u, '') : w));
}

export function lessonScore(query:Set<string>,text:string){
  const match=terms(text);
  let score=0;
  for(const word of match)if(query.has(word))score+=/[_0-9]/.test(word)?5:word.length>=6?2:1;
  const codes=[...query].filter(w=>/^(?:ts|err|e|http|sql)\d{2,6}$/i.test(w));
  if(codes.length&&codes.some(w=>match.has(w)))score+=10;
  else if(codes.length&&[...match].some(w=>/^(?:ts|err|e|http|sql)\d{2,6}$/i.test(w)))return 0;
  return score;
}
export function relevantIds(prompt:string,items:readonly {id:string;text:string}[]){
  const query=terms(prompt);if(!query.size||/^(?:что такое|что значит|расскажи о|где настройки)/iu.test(prompt.trim()))return [];
  return items.slice(0,256).map(({id,text})=>({id,score:lessonScore(query,`${id} ${text}`)}))
    .filter(x=>x.score>=3).sort((a,b)=>b.score-a.score).slice(0,2).map(x=>x.id);
}
export function taskQuery(prompt:string,previous:string){
  return /^(?:продолжай|продолжи(?:ть)?|дальше|продолжим)(?: работу)?[.!\s]*$/iu.test(prompt.trim())?previous:prompt.slice(0,4096);
}
export function localLessonTexts(prompt: string, lessons: readonly { text: string;created?:number;origin?:'recorded'|'outcome' }[]): string[] {
  const query = terms(prompt.slice(0, 4096));
  if (!query.size) return [];
  const now=Date.now();
  const candidates = lessons.map(({ text,created,origin }) => {
    const age=created?Math.max(0,now-created):0;
    const penalty=age>180*86400000?1:age>60*86400000?0.25:0;
    return {text,score:lessonScore(query,text)-penalty+(origin==='recorded'?0.25:0)};
  });
  return candidates.filter(item => item.score >= 2).sort((a, b) => b.score - a.score)
    .slice(0, 2).map(item => item.text);
}
