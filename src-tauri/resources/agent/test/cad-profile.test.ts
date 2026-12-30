import { expect, it } from 'vitest';
import { streamSimple } from '@earendil-works/pi-ai/api/openai-completions';
import { normalizeContext, type Model } from '@earendil-works/pi-ai';
import { cadPayload, cadTool, compactForTarget } from '../src/sdk/cad-profile.ts';
import { estimateSessionContext, type SdkSession } from '../src/sdk/adapter.ts';
import { targetBudget } from '../src/sessions/worker.ts';

const cad = {provider:'local-qwen4', id:'cad-engineer', api:'openai-completions', contextWindow:32768, maxTokens:8192};
const names = ['read','question','use_skill','mesh_freecad_execute_code','mesh_freecad_inspect_engineer_part','mesh_freecad_get_view','desktop_browser_browser_click','mesh_creality_print_slice','hub_exchange'];
it('keeps FreeCAD code and validation but not printing or unlisted extensions',()=>{
  for (const name of ['mesh_freecad_execute_code','mesh_freecad_inspect_check_solid','mesh_freecad_inspect_cad_search','mesh_freecad_inspect_backup_document']) expect(cadTool(name)).toBe(true);
  for (const name of ['mesh_freecad_inspect_manufacturing_check','mesh_creality_k2_start','mesh_creality_print_slice','mesh_freecad_other','desktop_browser_browser_click']) expect(cadTool(name)).toBe(false);
});
const tools = names.map((name,i)=>({name,description:'x'.repeat(i<6?600:44800),parameters:{type:'object'}}));
const session = {systemPrompt:'x'.repeat(10298*4), messages:[], getContextUsage:()=>null,
  getActiveToolNames:()=>names, getAllTools:()=>[...tools,{name:'mesh_freecad_inspect_disabled',description:'x'.repeat(99999)}]} as unknown as SdkSession;

it('fits CAD before switching while retaining all tools for the original model',()=>{
  const limit = targetBudget(cad).limit;
  const full = estimateSessionContext(session);
  expect(full.tokens).toBeGreaterThan(44000);
  const next = estimateSessionContext(session,cad);
  expect(next.tokens).toBeLessThan(limit);
  expect(next.tools).toBeGreaterThan(900);
  expect(next.system).toBe(10298);
  expect(estimateSessionContext(session,{...cad,id:'qwen4-35b-a3b'})).toEqual(full);
  expect(estimateSessionContext(session,{...cad,provider:'other'})).toEqual(full);
  expect(estimateSessionContext(session)).toEqual(full);
});

it('filters actual SDK HTTP JSON, not just the estimate, without activating or rewriting tools',async()=>{
  const model:Model<'openai-completions'>={...cad,api:'openai-completions',name:'CAD',baseUrl:'http://127.0.0.1:1/v1',reasoning:false,input:['text'],cost:{input:0,output:0,cacheRead:0,cacheWrite:0}};
  const context=normalizeContext({messages:[{role:'system',content:'fixture',timestamp:1,toolsAdded:tools as never},{role:'user',content:'fixture',timestamp:2}]});
  let sent: {tools:{function:{name:string}}[]}|undefined;
  const result=await streamSimple(model,context,{apiKey:'fixture',onPayload:p=>cadPayload(model,p),fetch:async(_,init)=>{
    sent=JSON.parse(String(init?.body));
    return new Response('data: {"choices":[{"index":0,"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',{headers:{'Content-Type':'text/event-stream'}});
  }}).result();
  expect(result.stopReason).toBe('stop');
  expect(sent?.tools.map(t=>t.function.name)).toEqual(names.slice(0,6));
  expect(JSON.stringify(sent).length).toBeLessThan(8000);
  const original={tools:[{function:{name:'hub_exchange'}}],tool_choice:'required',messages:['keep']};
  expect(cadPayload(cad,original)).toEqual({messages:['keep']});
  expect(cadPayload({...cad,id:'another'},original)).toBe(original);
});

it('bounds the large source tail and restores its settings after a failed compaction',async()=>{
  let recent=20000;
  const source={settingsManager:{getCompactionSettings:()=>({keepRecentTokens:recent}),applyOverrides:(p:{compaction:{keepRecentTokens:number}})=>{recent=p.compaction.keepRecentTokens;}},compact:async()=>{expect(recent).toBe(800);throw Error('offline');}} as unknown as SdkSession;
  await expect(compactForTarget(source,cad,4000)).rejects.toThrow('offline');
  expect(recent).toBe(20000);
});
