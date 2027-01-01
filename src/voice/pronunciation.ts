import {form,spokenNumbers} from './numbers';
// Only text handed to the synthesizer is rewritten. No regular expressions,
// SSML or executable substitutions are accepted in device dictionaries.
const terms:Record<string,string>={
  Enki:'Энки',OpenAI:'Оупен эй ай',ChatGPT:'Чат джи пи ти',GPT:'Джи пи ти',Grok:'Грок',Codex:'Кодекс',DeepSeek:'Дипсик',Qwen:'Квен',Silero:'Силеро',RHVoice:'Эр эйч войс',GigaAM:'Гига эм',
  Proxmox:'Проксмокс',Linux:'Линукс',Ubuntu:'Убунту',Windows:'Виндоус',Apple:'Эпл',MacBook:'Макбук',macOS:'мак ос',iPhone:'айфон',NVIDIA:'Энвидиа',FreeCAD:'Фри кад',Blender:'Блендер',GitHub:'Гитхаб',Docker:'Докер',Python:'Пайтон',JavaScript:'Джава скрипт',TypeScript:'Тайп скрипт',
  API:'эй пи ай',MCP:'эм си пи',CPU:'си пи ю',GPU:'джи пи ю',VRAM:'видеопамять',RAM:'оперативная память',SSD:'эс эс ди',USB:'ю эс би',TTS:'синтез речи',ASR:'распознавание речи',SSH:'эс эс эйч',HTTP:'эйч ти ти пи',HTTPS:'эйч ти ти пи эс',URL:'адрес',JSON:'джейсон',SQL:'эс кью эл',PDF:'пи ди эф',CAD:'кад',LAN:'локальная сеть',VPN:'ви пи эн',WiFi:'вай фай','Wi-Fi':'вай фай',
};
const units:Record<string,string[]>={
  'ГБ':['гигабайт','гигабайта','гигабайт'], 'МБ':['мегабайт','мегабайта','мегабайт'], 'ГиБ':['гибибайт','гибибайта','гибибайт'], 'МиБ':['мебибайт','мебибайта','мебибайт'],
  'мм':['миллиметр','миллиметра','миллиметров'],'см':['сантиметр','сантиметра','сантиметров'],'мс':['миллисекунда','миллисекунды','миллисекунд'],'Вт':['ватт','ватта','ватт'],'%':['процент','процента','процентов'],'°C':['градус','градуса','градусов'],
};
const key='enki.pronunciation.device.v1';
export function readLexicon(){try{return localStorage.getItem(key)??'';}catch{return '';}}
function parse(value:string){
  if(value.length>6000)throw Error('Словарь слишком большой: до 6000 символов.');
  const map=new Map<string,string>();
  for(const [i,line] of value.split('\n').entries()){
    if(!line.trim())continue;
    const [term,speech,...rest]=line.split('=').map(x=>x.trim());
    if(rest.length||!term||!speech||term.length>60||speech.length>120||!/[\p{L}\p{N}]/u.test(term)||!/[\p{L}\p{N}]/u.test(speech)||/[<>]/.test(speech))throw Error(`Строка ${i+1}: укажите слово = произношение.`);
    const id=term.toLowerCase();if(map.has(id))throw Error(`Строка ${i+1}: повтор слова.`);
    map.set(id,speech);
  }
  if(map.size>100)throw Error('Не более 100 замен.');
  return map;
}
export function saveLexicon(value:string){parse(value);localStorage.setItem(key,value);}
const escape=(s:string)=>s.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
export function reader(dictionary=readLexicon()){
  const words=new Map(Object.entries(terms).map(([k,v])=>[k.toLowerCase(),v]));
  try{for(const [k,v] of parse(dictionary))words.set(k,v);}catch{/* damaged preferences: keep defaults */}
  const match=new RegExp(`(?<![\\p{L}\\p{N}_])(?:${[...words.keys()].sort((a,b)=>b.length-a.length).map(escape).join('|')})(?![\\p{L}\\p{N}_])`,'giu');
  return (source:string)=>spokenNumbers(source
    .replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+|```\w*)/,'')
    .replace(/!?\[([^\]\n]{0,500})\]\([^)]*\)/g,'$1').replace(/\*\*|__|`/g,'')
    .replace(/https?:\/\/[^\s<>]+/gi,url=>'ссылка'+(/[.,!?;:]$/.test(url)?url.slice(-1):''))
    .replace(/(?:[\p{Extended_Pictographic}\uFE0F\u200D])+/gu,' ')
    .replace(/(\d)\s*[×хx]\s*(?=\d)/g,'$1 на ')
    .replace(/(\d+(?:[.,]\d+)?)\s*(ГиБ|МиБ|МБ|ГБ|мм|см|мс|Вт|%|°C)(?![\p{L}\p{N}])/gu,(_,value:string,unit:string)=>{
      const index=form(Number(value.replace(',','.')));
      return `${value.replace('.',',')} ${units[unit][index]}${unit==='°C'?' Цельсия':''}`;
    })
    .replace(match,t=>words.get(t.toLowerCase())??t)
    .replace(/\s+/g,' ').trim());
}
