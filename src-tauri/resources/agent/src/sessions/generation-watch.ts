import { createHash } from 'node:crypto';
import type { SdkEvent } from '../sdk/adapter.ts';

export function watchedModel(provider:string,id:string) {
  return (provider==='local-qwen' && id==='qwen38-flash-next') || (provider==='local-glimmer' && id==='muse-glimmer-1.5-30b-nvfp4');
}

// One instance per accepted command. No transcript, arguments or tool output
// leave the worker. Only exact periodic tails are considered, never JSON deltas.
export class GenerationWatch {
  private tail=''; private since=0; private channel='';
  private lastRead=''; private reads=0;
  private read?:{id:string;hash:string};
  private truncated=false;
  private cuts=0;
  private started=Date.now();
  private stats={calls:0, limits:0, retries:0, repeats:0, cap:0, output:0, reasoning:0, elapsed:0, stopped:false};
  constructor(readonly provider:string, readonly model:string) {}
  snapshot(){return {...this.stats,elapsed:Math.max(0,Date.now()-this.started)};}
  request(payload:unknown){
    const cap=(payload as {max_tokens?:number})?.max_tokens;
    this.stats.cap=typeof cap==='number' && Number.isSafeInteger(cap) && cap>0 ? cap : 0;
    this.stats.calls++; this.stats.output=this.stats.reasoning=0;
    this.tail='';this.since=0;this.channel='';
    if(this.truncated){this.stats.retries++;this.truncated=false;}
  }
  private stop(reason:string){this.stats.stopped=true;return reason;}
  private delta(channel:string,text:string){
    if(this.channel!==channel){this.channel=channel;this.tail='';this.since=0;}
    this.tail=(this.tail+text.slice(-8192)).slice(-8192);this.since+=text.length;
    if(this.tail.length<8192||this.since<1024)return;
    this.since=0;
    const s=this.tail;
    // Match at least 16 copies of an identical sequence. Prose/code in the
    // visible answer is diagnostic only: valid tables and files can repeat.
    for(let n=1;n<=512;n++){
      if(s[0]!==s[n]||s.slice(n)!==s.slice(0,-n))continue;
      this.stats.repeats++;
      if(channel==='thinking_delta' && /\p{L}/u.test(s) && !/[{}\[\]`|<>]/.test(s))
        return this.stop('Повторяются одни и те же рассуждения. Генерация остановлена. Проверьте историю перед продолжением.');
      return;
    }
  }
  observe(event:SdkEvent):string|undefined {
    if(this.stats.stopped)return;
    if(event.type==='auto_retry_start')this.stats.retries++;
    if(event.type==='message_start' && event.message.role==='user'){
      this.reads=0;this.lastRead='';this.read=undefined;
    }
    if(event.type==='message_update'){
      const d=event.assistantMessageEvent;
      if(d.type==='thinking_delta'||d.type==='text_delta')return this.delta(d.type,d.delta);
      if(d.type==='toolcall_start'||d.type==='thinking_start'||d.type==='text_start')this.tail='';
    }
    if(event.type==='message_end' && event.message.role==='assistant'){
      const msg=event.message;
      this.stats.output=msg.usage?.output??0;this.stats.reasoning=msg.usage?.reasoning??0;
      if(msg.stopReason==='length'){
        this.stats.limits++;
        if(msg.content.some(c=>c.type==='toolCall')){
          // Pi fails these calls without executing them and asks for fresh
          // arguments. Allow one such recovery per command, not a retry loop.
          if(++this.cuts>1)return this.stop('Повторный обрыв вызова инструмента. Проверьте результат и разделите правку на части.');
          this.truncated=true;
        }
      }
    }
    if(event.type==='tool_execution_start'){
      this.read=undefined;
      if(event.toolName!=='read'){this.reads=0;this.lastRead='';return;}
      try { this.read={id:event.toolCallId,hash:createHash('sha256').update(JSON.stringify(event.args)??'').digest('hex')}; }
      catch { this.reads=0;this.lastRead=''; }
    }
    if(event.type==='tool_execution_end' && this.read?.id===event.toolCallId){
      const read=this.read;this.read=undefined;
      const content=event.result?.content;
      if(!Array.isArray(content)||!content.length||content.some(part=>part?.type!=='text'||typeof part.text!=='string')){
        this.reads=0;this.lastRead='';return;
      }
      const hash=createHash('sha256').update(read.hash).update(String(event.isError));
      for(const part of content)hash.update(`${part.text.length}:`).update(part.text);
      const key=hash.digest('hex');
      this.reads=key===this.lastRead?this.reads+1:1;this.lastRead=key;
      if(this.reads>=3)this.stats.repeats++;
      if(this.reads>=6)return this.stop('Шесть одинаковых чтений подряд без изменения результата. Работа остановлена.');
    }
  }
}
