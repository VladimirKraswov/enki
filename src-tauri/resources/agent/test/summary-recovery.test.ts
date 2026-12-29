import {it,expect,vi} from 'vitest';
import {generateSummaryWithUsage} from '@earendil-works/pi-coding-agent';
import {recoverLocalSummary,summaryError} from '../src/sdk/summary-recovery.ts';
import type {SdkSession} from '../src/sdk/adapter.ts';
type Stream=SdkSession['agent']['streamFunction'];
const system='You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified.\n\nDo NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.';
const history='<conversation>\nSTART '+ 'a'.repeat(2000)+'🟢'+ 'b'.repeat(2000)+' END</conversation>\n# Required format';
const model={provider:'local-qwen',id:'qwen38-flash-next',maxTokens:16384} as Parameters<Stream>[0];
const ctx={messages:[{role:'system',content:system,timestamp:0},{role:'user',content:[{type:'text',text:history}],timestamp:1}]} as Parameters<Stream>[1];
const options={cacheRetention:'none',reasoning:'xhigh'} as Parameters<Stream>[2];
function fixture(states:string[]){
 const seen:string[]=[],spy=vi.fn(async(_m,p,_o)=>{
  seen.push(p.messages[1].content[0].text);const stopReason=states.shift();
  return {result:async()=>({stopReason,content:[{type:'text',text:'checkpoint '+seen.length}]})};
 });return {seen,spy,run:recoverLocalSummary(spy as unknown as Stream)};
}
it('only summarizes with low effort, then splits and merges once on a length failure',async()=>{
 const f=fixture(['length','stop','stop','stop']);const result=await(await f.run(model,ctx,options)).result();
 expect(result.stopReason).toBe('stop');expect(result.content).toEqual([{type:'text',text:'checkpoint 4'}]);expect(f.spy).toHaveBeenCalledTimes(4);
 expect(f.seen[1].split('<fragment>\n')[1].split('\n</fragment>')[0]+f.seen[2].split('<fragment>\n')[1].split('\n</fragment>')[0]).toBe(history);
 expect(f.seen[3]).toContain('checkpoint 2');expect(f.seen[3]).toContain('checkpoint 3');expect(f.seen[3]).toContain('# Required format');
 expect(f.spy.mock.calls.every(([m,,o])=>m===model&&o.reasoning==='low')).toBe(true);expect(options?.reasoning).toBe('xhigh');
});
it('never returns a partial recovery, never loops or changes the model',async()=>{
 for(const states of [['length','length'],['length','stop','stop','length']]){
  const f=fixture(states);expect((await(await f.run(model,ctx,options)).result()).stopReason).toBe('length');expect(f.spy.mock.calls.length).toBeLessThanOrEqual(4);
 }
 const f=fixture(['stop']);await f.run(model,ctx,options);expect(f.spy).toHaveBeenCalledTimes(1);
});
it('recovers an Astra length stop with the same provider and keeps ordinary responses intact',async()=>{
 const astra={...model,provider:'kz-codex',id:'gpt-6.3-astra',maxTokens:32768,reasoning:false};
 const f=fixture(['length','stop','stop','stop']);
 const result=await generateSummaryWithUsage([{role:'user',content:'checkpoint-id',timestamp:0}],astra,undefined,undefined,undefined,undefined,undefined,undefined,'off',f.run);
 expect(result.text).toBe('checkpoint 4');expect(f.spy.mock.calls.every(([m,,o])=>m===astra&&!o.reasoning&&o.maxTokens===32768)).toBe(true);
 const ordinary=fixture(['length']);await ordinary.run(astra,ctx,{...options,cacheRetention:'short'});expect(ordinary.spy).toHaveBeenCalledTimes(1);
});

it('also recovers a split turn prefix and preserves its format, without matching arbitrary prompts',async()=>{
 const text='# Conversation\nearlier messages\n\n# Instructions\nThe messages above are earlier context from an ongoing conversation.\n## Original Request';
 const prefix={messages:[ctx.messages[0],{role:'user',content:[{type:'text',text}],timestamp:1}]} as Parameters<Stream>[1];
 const f=fixture(['length','stop','stop','stop']);await f.run({...model,provider:'kz-codex',id:'gpt-6.3-astra'},prefix,options);
 expect(f.seen).toHaveLength(4);expect(f.seen[3]).toContain('## Original Request');
 const other=fixture(['length']);await other.run(model,{...prefix,messages:[prefix.messages[0],{role:'user',content:[{type:'text',text:'# Conversation\\nnot a summary'}],timestamp:1}]},options);
 expect(other.seen).toHaveLength(1);
});

it('does not modify ordinary requests or initiate paid fallback',async()=>{
 const f=fixture(['length','length']);await f.run(model,ctx,{...options,cacheRetention:'short'});await f.run({...model,provider:'cloud'},ctx,options);expect(f.spy).toHaveBeenCalledTimes(2);expect(f.spy.mock.calls.every(([,p,o])=>p===ctx&&o.reasoning==='xhigh')).toBe(true);
});
it('the real pinned SDK accepts only the completed merged summary and rejects repeated length',async()=>{
 for(const states of [['length','stop','stop','stop'],['length','stop','length']]){
  const f=fixture(states),call=()=>generateSummaryWithUsage([{role:'user',content:'LOCK-123',timestamp:0}],{...model,reasoning:true},undefined,undefined,undefined,undefined,'Keep LOCK-123','Prior work','xhigh',f.run);
  if(states.length===4)expect((await call()).text).toBe('checkpoint 4');else await expect(call()).rejects.toThrow('generation hit the token cap');
  expect(f.seen[0]).toContain('LOCK-123');expect(f.seen[0]).toContain('Prior work');expect(f.spy.mock.calls[0][2].reasoning).toBe('low');
 }
});
it('does not continue recovery after cancellation',async()=>{
 const c=new AbortController();let n=0;const stream=vi.fn(async()=>({result:async()=>{n++;c.abort();return {stopReason:'length',content:[]}}}));
 await expect(recoverLocalSummary(stream as unknown as Stream)(model,ctx,{...options,signal:c.signal})).rejects.toThrow();expect(n).toBe(1);
 expect(summaryError('Auto-compaction failed: generation hit the token cap and the summary is incomplete')).toContain('история сохранена');
});
