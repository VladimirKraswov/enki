import {createHash} from 'node:crypto';
import {Type} from 'typebox';
import type {SdkExtension,SdkImage,SdkMessage,SdkModel} from '../sdk/adapter.ts';

// Working-set budgets, not the provider's advertised maximum. Leave room for
// tool batches and avoid filling the 64 MiB LAN request with old screenshots.
export function visualLimit(model:Pick<SdkModel,'provider'|'id'|'input'|'inputLimits'>){
  if(!model.input.includes('image'))return 0;
  const limits=model.inputLimits?.images;
  const budget=model.provider==='local-glimmer'&&model.id==='muse-glimmer-1.5-30b-nvfp4'?12:
    model.provider==='local-qwen'&&model.id==='qwen38-flash-next'?8:model.provider.startsWith('local-')?4:16;
  // Pi can group several tool outputs into one image message.
  return Math.min(budget,limits?.maxPerRequest??Infinity,limits?.maxPerMessage??Infinity);
}
function frames(messages:readonly SdkMessage[]){
  const result:{i:number;j:number;image:SdkImage;priority:number}[]=[];
  messages.forEach((m,i)=>{
    if((m.role!=='user'&&m.role!=='toolResult'&&m.role!=='custom')||!Array.isArray(m.content))return;
    const priority=m.role==='user'||(m.role==='toolResult'&&m.toolName==='question')?2:1;
    m.content.forEach((block,j)=>{if(block.type==='image')result.push({i,j,image:block,priority});});
  });
  return result;
}
const ref=(image:SdkImage)=>createHash('sha256').update(image.mimeType).update(':').update(image.data).digest('hex').slice(0,32);
export function readFrame(messages:readonly SdkMessage[],id:string){
  if(/^[a-f0-9]{32}$/.test(id)){
    const found=frames(messages).findLast(f=>ref(f.image)===id);
    if(found)return {...found.image};
  }
  throw Error('Кадр не найден в этой ветке чата. Не угадывайте идентификатор.');
}
export function projectImages(messages:SdkMessage[],limit:number):SdkMessage[]{
  const all=frames(messages);let bytes=48*1024*1024;
  if(all.length<=limit&&all.reduce((n,f)=>n+f.image.data.length,0)<=bytes)return messages;
  // Always reserve the newest frame (including an explicit recall), then
  // user attachments and question answers, then newest intermediate results.
  if(all.length)all[all.length-1].priority=3;
  const removed=new Map<number,Map<number,string>>();
  for(const f of all.sort((a,b)=>b.priority-a.priority||b.i-a.i||b.j-a.j)){
    if(limit>0&&f.image.data.length<=bytes){limit--;bytes-=f.image.data.length;continue;}
    if(!removed.has(f.i))removed.set(f.i,new Map());
    removed.get(f.i)!.set(f.j,ref(f.image));
  }
  return messages.map((m,i)=>{
    const ids=removed.get(i);if(!ids||!('content' in m)||!Array.isArray(m.content))return m;
    return {...m,content:m.content.map((block,j)=>ids.has(j)?{type:'text',text:`[Изображение в истории, не в запросе. Для просмотра: recall_image id=${ids.get(j)}]`}:block)} as SdkMessage;
  });
}
export const visualWindow:SdkExtension={name:'enki-visual-window',factory:pi=>{
  pi.on('context',(event,ctx)=>{
    // Text-only routes keep the existing attachment/SDK conversion contract.
    // Never replace their attachments with handles that they cannot open.
    if(!ctx.model?.input.includes('image'))return;
    const messages=projectImages(event.messages,visualLimit(ctx.model));
    if(messages!==event.messages)return {messages};
  });
  pi.registerTool({name:'recall_image',label:'Открыть кадр чата',description:'Повторно посмотри изображение по точному id из отметки в контексте текущего чата. Архивный кадр не подходит для координат нового клика.',
    parameters:Type.Object({id:Type.String({pattern:'^[a-f0-9]{32}$'})},{additionalProperties:false}),
    async execute(_call,{id},_signal,_update,ctx){
      if(!ctx.model?.input.includes('image'))throw Error('Нужна модель с поддержкой изображений.');
      const entries=ctx.sessionManager.getBranch();
      const reset=entries.findLastIndex(e=>e.type==='compaction'&&!!(e.details as {context_reset?:unknown}|undefined)?.context_reset);
      const branch=entries.slice(reset+1).flatMap(e=>e.type==='message'?[e.message]:[]);
      return {content:[readFrame(branch,id)],details:{id}};
    }});
}};
