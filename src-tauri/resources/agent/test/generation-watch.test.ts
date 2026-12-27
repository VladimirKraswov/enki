import { expect,it } from 'vitest';
import {GenerationWatch,watchedModel} from '../src/sessions/generation-watch.ts';
import type {SdkEvent} from '../src/sdk/adapter.ts';
const fresh=()=>new GenerationWatch('local-glimmer','muse-glimmer-1.5-30b-nvfp4');
const delta=(type:string,delta:string)=>({type:'message_update',assistantMessageEvent:{type,delta}} as SdkEvent);
it('isolates exact models, new commands and request fit from prior limits',()=>{
  expect(watchedModel('local-glimmer','muse-glimmer-1.5-30b-nvfp4')).toBe(true);
  expect(watchedModel('local-qwen','qwen38-flash-next')).toBe(true);
  expect(watchedModel('local-glimmer','qwen38-flash-next')).toBe(false);
  const w=fresh();w.request({max_tokens:1600});
  const cut={type:'message_end',message:{role:'assistant',content:[{type:'toolCall'}],stopReason:'length',usage:{output:1600,reasoning:200}}} as SdkEvent;
  expect(w.observe(cut)).toBeUndefined();expect(w.snapshot()).toMatchObject({calls:1,limits:1,retries:0,output:1600,reasoning:200,cap:1600});
  w.request({max_tokens:65536});expect(w.snapshot()).toMatchObject({calls:2,retries:1,output:0,cap:65536});
  expect(w.observe(cut)).toContain('Повторный');expect(w.snapshot().stopped).toBe(true);
  expect(fresh().snapshot()).toMatchObject({stopped:false,limits:0,retries:0});
});
it('stops only exact long periodic reasoning, not ordinary text, tools, tables or varying steps',()=>{
  const w=fresh();const repeated='I should try this again. '.repeat(400);
  for(const kind of ['text_delta','toolcall_delta'])expect(w.observe(delta(kind,repeated))).toBeUndefined();
  expect(w.observe(delta('thinking_delta','| a | b |\n'.repeat(1000)))).toBeUndefined();
  expect(w.observe(delta('thinking_delta',Array.from({length:1000},(_,i)=>`step ${i} check`).join(' ')))).toBeUndefined();
  const stops=repeated.match(/.{1,128}/g)!.map(s=>w.observe(delta('thinking_delta',s))).filter(Boolean);
  expect(stops).toHaveLength(1);expect(JSON.stringify(w.snapshot())).not.toContain('should');
});
it('counts identical read results and resets when the result changes',()=>{
  const w=fresh();let i=0;
  const read=(text:string)=>{const toolCallId=String(i++); w.observe({type:'tool_execution_start',toolName:'read',toolCallId,args:{path:'secret-fixture'}});return w.observe({type:'tool_execution_end',toolName:'read',toolCallId,result:{content:[{type:'text',text}]},isError:false});};
  for(let j=0;j<5;j++)expect(read('a')).toBeUndefined();
  for(let j=0;j<5;j++)expect(read('b')).toBeUndefined();
  expect(read('b')).toContain('Шесть');expect(JSON.stringify(w.snapshot())).not.toContain('secret-fixture');
});
