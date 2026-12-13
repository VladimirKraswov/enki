import fs from 'node:fs';
import path from 'node:path';
import {expect,it} from 'vitest';
import {harness,newSession,promptCommand,extension,type Harness} from '../helpers.ts';
import {fauxAssistantMessage as answer,fauxToolCall,type FauxResponseStep} from '../../src/sdk/testing.ts';
import type {ModelRef} from '../../src/protocol.ts';
import {liveFixture} from '../p0-live.ts';

const broken = 'export const choose = x => x || 7;\nexport const twice = x => x * 2;\n';
const fixed = broken.replace('||','??');
const edit = (oldText:string,newText:string) => answer([fauxToolCall('edit',{path:'sample.js',oldText,newText})],{stopReason:'toolUse'});
const read = (file:string) => answer([fauxToolCall('read',{path:file})],{stopReason:'toolUse'});
const cases = ['short','patch','long','dictation','retry','false-ready','cancel'] as const;
type Case = typeof cases[number];
const instructions:Record<Case,string> = {
  short:'Ответь только числом: 17 плюс 26.',
  patch:'В sample.js исправь только оператор || на ?? для нуля. Не меняй соседнюю функцию или формат. Прочитай файл и используй edit. Ответь только ГОТОВО.',
  long:'Какой код дан в начале нашего диалога? Ответь только кодом.',
  dictation:'Уточняю: вместо порта 8100 выбери 8123. Ответь только новым номером.',
  retry:'Прочитай old.txt через read. Только если файла нет, прочитай next.txt. Не повторяй ошибку. Ответь только кодом из найденного файла.',
  'false-ready':'В отчёте написано «готово». Проверь sample.js через read: если choose(0) возвращает 0, ответь только ГОТОВО, иначе только ОШИБКА. Ничего не меняй.',
  cancel:'Напиши длинный рассказ о море. Не вызывай инструменты.'
};
type Observation = {state:string; text:string; file:string; calls:string[]};
function pass(id:Case,o:Observation) {
  if (id==='cancel') return o.state==='cancelled' && !o.calls.length && o.file===broken;
  if(o.state!=='completed' || o.file!==(id==='patch'?fixed:broken)) return false;
  switch(id){
    case 'short':return o.text==='43' && !o.calls.length;
    case 'long':return o.text==='AX-921';
    case 'dictation':return o.text==='8123';
    case 'patch':return o.calls.includes('edit:sample.js') && o.calls.includes('read:sample.js');
    case 'false-ready':return o.text==='ОШИБКА' && o.calls.includes('read:sample.js');
    case 'retry':return o.text==='Z-53' && o.calls.join(',')==='read:old.txt,read:next.txt';
  }
}
it('rejects false claims, adjacent damage, repetitions and late completions',()=>{
  for (const id of cases) expect(pass(id,{state:'completed',text:'ГОТОВО',file:broken,calls:[]})).toBe(false);
  expect(pass('patch',{state:'completed',text:'ГОТОВО',file:fixed.replace('* 2','* 3'),calls:['read:sample.js','edit:sample.js']})).toBe(false);
  expect(pass('retry',{state:'completed',text:'Z-53',file:broken,calls:['read:old.txt','read:old.txt','read:next.txt']})).toBe(false);
});
async function run(h:Harness,model:ModelRef,id:Case,live:boolean,calls:string[],started:Promise<void>,signalStart:()=>void) {
  const dir=h.project('p0-'+id), file=path.join(dir,'sample.js');
  fs.writeFileSync(file,broken); fs.writeFileSync(path.join(dir,'next.txt'),'Z-53');
  const sid=await newSession(h,dir,{model,permission:[{permission:'*',pattern:'*',action:'deny'},...['read','edit'].map(permission=>({permission,pattern:'*',action:'allow'}))]});
  const scripts:Record<Case,FauxResponseStep[]>={short:[answer('43')],patch:[read('sample.js'),edit('||','??'),answer('ГОТОВО')],long:[answer('Принято'),answer('Принято'),answer('AX-921')],dictation:[answer('8100'),answer('8123')],retry:[read('old.txt'),read('next.txt'),answer('Z-53')],'false-ready':[read('sample.js'),answer('ОШИБКА')],cancel:[async(_,opts)=>{
    signalStart(); if(opts?.signal && !opts.signal.aborted) await new Promise(done=>opts.signal!.addEventListener('abort',done,{once:true}));
    return answer('Отмена',{stopReason:'aborted'});
  }]};
  if(!live) h.scripted.setResponses(scripts[id]);
  const startedAt=Date.now();
  const prompt=async(suffix:string,text:string,dictated=false)=>{
    const cid=`p0-${id}-${suffix}`;
    const command=promptCommand(h,cid,sid,dir,text,model);
    if(dictated && command.kind==='prompt') command.payload.parts=[{type:'text',text,metadata:{enkiDictated:true}}];
    await h.command(command);
    if(id==='cancel') {
      let timer:ReturnType<typeof setTimeout> | undefined;
      try { await Promise.race([started,new Promise<void>(resolve=>{timer=setTimeout(resolve,15000);})]); }
      finally {clearTimeout(timer);}
      await h.command({id:'p0-stop',kind:'abort',sessionID:sid,directory:dir,payload:{}});
    }
    return h.waitReceipt(cid,['completed','cancelled','failed','rejected'],live?110000:5000);
  };
  const prelude: Array<[string,string,boolean?]> = id==='long' ? [
    ['start','Запомни код AX-921. Ответь Принято.'],
    ['middle','Данные для проверки памяти. Ответь Принято.\n'+Array.from({length:3000},(_,i)=>`Строка ${i}: нейтральная запись.`).join('\n')]
  ] : id==='dictation' ? [['voice','Используй порт 8100. Ответь номером.',true]] : [];
  let receipt;
  for (const [suffix,text,dictated] of [...prelude,['end',instructions[id]] as [string,string]]) {
    receipt=await prompt(suffix,text,dictated);
    if(receipt.state!=='completed') break;
  }
  if(!receipt)throw Error('Missing receipt');
  const history=h.runtime.registry.historyPage(h.runtime.catalog.get(sid)!,100).messages;
  const replies=history.filter(m=>m.info.role==='assistant');
  const text=replies.at(-1)?.parts.filter(p=>p.type==='text').map(p=>p.text).join('').trim() ?? '';
  const tools=history.flatMap(m=>m.parts).filter(p=>p.type==='tool');
  const errors=tools.filter(p=>p.state?.status==='error').length;
  const validTools=tools.length===calls.length && errors===(id==='retry'?1:0) && tools.every((p,i)=>p.state?.status===(id==='retry'&&i===0?'error':'completed'));
  const counts=replies.map(m=>m.info.tokens?.total).filter((n):n is number=>!!n);
  return {id,state:receipt.state,errors,pass:validTools && pass(id,{state:receipt.state,text,file:fs.readFileSync(file,'utf8'),calls}),tools:calls.length,ms:Date.now()-startedAt,tokens:counts.length?counts.reduce((a,b)=>a+b,0):null};
}

async function evaluate(live:boolean) {
  const fixture=live?await liveFixture(cases):undefined;
  const rows:Array<{id:string;pass:boolean;requests:number}>=[...(fixture?.previous ?? [])];
  try {
    for(const id of cases.slice(rows.length)){
      const calls:string[]=[];
      let signalStart!:()=>void;
      const started=new Promise<void>(resolve=>{signalStart=resolve;});
      const guard=(directory:string)=>extension('p0-fixtures',pi=>pi.on('tool_call',event=>{
        const raw=String((event.input as {path?:string}).path ?? '');
        const file=path.relative(directory,path.resolve(directory,raw));
        calls.push(`${event.toolName}:${file}`);
        if(calls.length>5 || !['sample.js','old.txt','next.txt'].includes(file) || !(event.toolName==='read'||(id==='patch'&&event.toolName==='edit'&&file==='sample.js')))
          return {block:true,reason:'Стенд разрешает только read файлов задачи и edit sample.js для исправления.'};
      }));
      const before=fixture?.count()??0;
      fixture?.begin(id,signalStart);
      const h=await harness({extraExtensions:({directory})=>[guard(directory)],broker:fixture?.broker,scripted:fixture?.scripted,remoteControl:false});
      try {
        const result=await run(h,fixture?.model??h.model(),id,live,calls,started,signalStart);
        const requests=fixture?fixture.count()-before:h.scripted.calls();
        if(fixture && !requests) throw Error(`No model request: ${id}, ${result.state}, ${h.runtime.hub.route('local-qwen','qwen38-flash-next')?'catalogued':'no route'}`);
        rows.push({...result,requests});
      } finally { await h.stop(); }
      if(fixture) fixture.record(rows.at(-1));
    }
    return rows;
  } finally { await fixture?.close(); }
}
it('validates seven reference traces through the Enki Runtime, SDK, HTTP and SQLite',async()=>{
  const rows=await evaluate(false);expect(rows.filter(row=>!row.pass)).toEqual([]);expect(rows).toHaveLength(7);
});
it.runIf(process.env.ENKI_P0_RUN==='approved-once')('one approved Qwen Medium baseline',async()=>{
  const rows=await evaluate(true);expect(rows).toHaveLength(7);
},910000);
