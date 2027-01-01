import { invoke } from '@tauri-apps/api/core';
import { reader } from './pronunciation';

export const voices = {
  silero: {xenia:'Ксения (нейтральная)',kseniya:'Ксения',aidar:'Айдар',baya:'Бая',eugene:'Евгений'},
  rhvoice: {anna:'Анна',aleksandr:'Александр','aleksandr-hq':'Александр HQ',arina:'Арина',artemiy:'Артемий',elena:'Елена','evgeniy-rus':'Евгений',irina:'Ирина',mikhail:'Михаил',pavel:'Павел',tatiana:'Татьяна',victoria:'Виктория',vitaliy:'Виталий',yuriy:'Юрий'},
};
export type SpeechOptions = {engine:keyof typeof voices; voice:string; rate:number};
const key = 'enki.tts.device.v1';
export function options(): SpeechOptions {
  try {
    const data=JSON.parse(localStorage.getItem(key) ?? 'null');
    if(data && typeof data.engine==='string' && typeof data.voice==='string' && Object.prototype.hasOwnProperty.call(voices,data.engine) && Object.prototype.hasOwnProperty.call(voices[data.engine as keyof typeof voices],data.voice) && Number.isInteger(data.rate) && data.rate>=75 && data.rate<=150)
      return {engine:data.engine,voice:data.voice,rate:data.rate};
  } catch { /* use local defaults */ }
  return {engine:'silero',voice:'xenia',rate:100};
}
export function saveSpeech(value:SpeechOptions) { localStorage.setItem(key,JSON.stringify(value)); }

// Yield the first short clause without waiting for synthesis of the rest.
export function* phrases(source:string) {
  let limit=100;
  const prepare=reader();
  for (const line of source.split(/\r?\n/)) {
    let s=prepare(line);
    while (s) {
      let end=Math.min(limit,s.length);
      if (s.length>limit) {
        const part=s.slice(0,end+1);
        const sentence=Math.max(...['. ','! ','? '].map(mark=>part.lastIndexOf(mark)));
        const pause=sentence>=30?sentence:Math.max(...['; ',': ',', '].map(mark=>part.lastIndexOf(mark)));
        const space=part.lastIndexOf(' ');
        if (pause>=30) end=pause+1;
        else if (space>0) end=space;
        if (/[\uD800-\uDBFF]/.test(s[end-1])) end--;
      }
      const phrase=s.slice(0,end).trim(); s=s.slice(end).trimStart();
      if (/\p{L}|\p{N}/u.test(phrase)) {yield phrase;limit=250;}
    }
  }
}

type Status = {id:string; phase:'loading'|'playing'|'error'; error?:string};
const listeners=new Set<()=>void>();
export function subscribeSpeech(fn:()=>void) { listeners.add(fn);return ()=>{listeners.delete(fn);}; }
let status:Status|null=null;
export const speechStatus=()=>status;
function publish(next:Status|null){status=next;for(const fn of listeners)fn();}
let active:AudioContext|undefined;
export function stopSpeech(){
  const context=active;active=undefined;
  if(context)void context.close().catch(()=>{});
  publish(null);
}
export async function speak(id:string,text:string,settings=options()) {
  stopSpeech();
  let ctx:AudioContext|undefined;
  try {
    ctx=new AudioContext();active=ctx;
    publish({id,phase:'loading'});
    await ctx.resume();
    if(active!==ctx)return;
    let end=0, count=0;
    const queue:Promise<void>[]=[];
    const current=ctx;
    for (const phrase of phrases(text)) {
      if(active!==ctx)return;
      const bytes=await invoke<ArrayBuffer>('speak_phrase',{...settings,text:phrase});
      if(active!==ctx)return;
      const buffer=await ctx.decodeAudioData(bytes);
      if(active!==ctx)return;
      const source=ctx.createBufferSource();source.buffer=buffer;source.connect(ctx.destination);
      // Keep at most two phrases queued; close() cancels queued Web Audio nodes.
      const start=Math.max(ctx.currentTime,end);end=start+buffer.duration;
      queue.push(new Promise<void>(resolve=>{
        const finish=()=>{off();source.onended=null;resolve();};
        const off=subscribeSpeech(()=>{if(active!==current)finish();});
        source.onended=finish;
      }));
      source.start(start);
      if(++count===1)publish({id,phase:'playing'});
      if(queue.length>=2)await queue.shift();
    }
    if(!count)throw 'Нет текста для озвучивания.';
    await Promise.all(queue);
    if(active===ctx)stopSpeech();
  } catch(error) {
    if(active!==ctx)return;
    stopSpeech();publish({id,phase:'error',error:typeof error==='string'?error:'Не удалось озвучить текст. Проверьте звук и подключение к домашней сети.'});
  }
}
