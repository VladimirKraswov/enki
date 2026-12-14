// Narrow positive matches only. Never infer a permission from a format or path.
export interface Contract {
  tools?:string[];
  target?:string;
  format?:'number'|'literal'|'choice'|'echo';
  values?:string[];
}
const valueOnly=/^(?:используй|запомни|возьми) (?:порт|номер заказа|версию|лимит|таймаут|код проекта) [\w.-]{1,32}[.!]\s*ответь (?:только )?(?:значением|номером|числом)[.!]?$/iu;
const correction=/^уточняю:\s*вместо (?:порта )?[\w.-]{1,32} выбери [\w.-]{1,32}[.!]\s*ответь только (?:новым )?(?:значением|номером|числом)[.!]?$/iu;
const token=/^[\p{Lu}\d][\p{Lu}\d_-]{0,39}$/u;
export function contractFor(raw:string):Contract {
  const text=raw.trim();
  if(text.length>2000||text.includes(' … ')||text.includes('```'))return {};
  const c:Contract={};
  const echo=valueOnly.test(text)||correction.test(text);
  if(echo||/(?:^|[.!,:]\s*)(?:не вызывай инструменты|не используй инструменты|без инструментов)(?:[.!,:]|$)/iu.test(text))c.tools=[];
  const list=text.match(/(?:^|[.!]\s*)только ((?:read|edit|safe_edit|repo_inspect)(?:(?:, | и )(?:read|edit|safe_edit|repo_inspect))*)(?:, без запуска команд)?(?:[.!](?:\s|$)|$)/iu);
  if(!c.tools&&list)c.tools=list[1].toLowerCase().split(/, | и /u);
  const file=text.match(/^(?:исправь|измени|обнови|почини) (?:ошибку в |файл |в файле )?[`«"]?([\p{L}\d_-]+(?:\/[\p{L}\d_-]+)*\.[a-z][a-z\d_-]*)[`»"]?(?=[!,:\s]|\.(?:\s|$)|$)/iu)?.[1];
  if(file&&(!c.tools||c.tools.includes('read')&&(c.tools.includes('edit')||c.tools.includes('safe_edit')))&&
     !/(?:только анализ|без (?:изменений|правок)|не (?:меняй|изменяй|исправляй)|после подтверждения|если нужно|при необходимости|\?$)/iu.test(text))c.target=file;
  if(echo){
    const value=text.split(/[.!]\s+/u)[0].split(' ').at(-1)!;
    return {...c,format:'echo',values:[value]};
  }
  const end=text.match(/(?:^|[.!]\s*)ответь только ([^.!\n]+)[.!]?$/iu)?.[1];
  if(!end)return c;
  if(/^(?:числом|(?:новым )?номером)$/iu.test(end))c.format='number';
  else {
    const pair=end.match(/^([^ ,]+), если файл изменён, иначе ([^ ,]+)$/iu);
    if(pair&&token.test(pair[1])&&token.test(pair[2])&&c.target){c.format='choice';c.values=pair.slice(1);}
    else if(!/(?:если|иначе|в случае)/iu.test(text)&&token.test(end)&&!['JSON','YAML','HTML','XML','CSV','SQL','URL','ID','CSS','JS','TS','PDF','ZIP'].includes(end)){
      c.format='literal';c.values=[end];
    }
  }
  return c;
}
export function formatMismatch(c:Contract,text:string,changed:boolean){
  if(!c.format)return false;
  if(c.format==='number')return !/^[+-]?\d+(?:[.,]\d+)?$/u.test(text.trim());
  return text.trim()!==c.values?.[c.format==='choice'&&!changed?1:0];
}
export function restrictPayload(payload:unknown,allowed?:string[]){
  if(!allowed||!payload||typeof payload!=='object'||!('tools' in payload)||!Array.isArray(payload.tools))return;
  const tools=payload.tools.filter(t=>allowed.includes(t?.function?.name??t?.name));
  const next:Record<string,unknown>={...payload,tools};
  if(!tools.length){delete next.tools;delete next.tool_choice;delete next.parallel_tool_calls;}
  return next;
}
