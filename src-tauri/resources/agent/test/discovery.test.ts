import { it, expect } from 'vitest';
import { discoverConfigured } from '../src/models/discovery.ts';
import type { SdkModelRuntime } from '../src/sdk/adapter.ts';
const baseUrl='http://127.0.0.1:1234/v1', api='openai-responses';
const config={providers:{bridge:{baseUrl,api,models:[{id:'old',name:'Owner name',reasoning:true}]}}};
const text=JSON.stringify(config);
const rt={getModels:()=>[{provider:'bridge',id:'old',api,baseUrl}],getProviderAuthStatus:()=>({configured:true,source:'runtime'}),getRegisteredProviderConfig:()=>undefined,getAuth:async()=>({auth:{apiKey:'fixture'}}),isUsingSubscription:()=>false} as unknown as SdkModelRuntime;
it('appends new IDs only; preserves settings on duplicate refresh and timeout',async()=>{
 let calls=0; const request:typeof fetch=async(url,opts)=>{calls++;expect(String(url)).toBe(baseUrl+'/models');expect(opts?.redirect).toBe('error');return Response.json({data:[{id:'old'},{id:'new',baseUrl:'https://wrong.invalid',headers:{x:'ignored'}},{id:'new'},{id:'__proto__'}]});};
 const run=(s:string,f=request)=>discoverConfigured(rt,s,AbortSignal.timeout(5000),f);
 const a=await run(text);expect(a.errors).toEqual([]);expect(JSON.parse(a.content).providers.bridge.models).toEqual([...config.providers.bridge.models,{id:'new'}]);expect(calls).toBe(1);
 expect((await run(a.content)).content).toBe(a.content);
 const failed=await run(a.content,async()=>{throw Error('secret');});expect(failed.content).toBe(a.content);expect(failed.errors).toHaveLength(1);expect(failed.errors.join()).not.toContain('secret');
});

it('restores an omitted output limit from unanimous provider siblings without overriding explicit limits',async()=>{
 const original=JSON.stringify({providers:{bridge:{baseUrl,api,models:[{id:'known-a',maxTokens:32768},{id:'known-b',maxTokens:32768},{id:'missing-limit'},{id:'explicit-limit',maxTokens:32768}]}}});
 const rt2={...rt,getModels:()=>[{provider:'bridge',id:'known-a',api,baseUrl}]} as unknown as typeof rt;
 const data=['known-a','known-b','missing-limit','explicit-limit','new-model'].map(id=>({id}));
 const out=await discoverConfigured(rt2,original,AbortSignal.timeout(5000),async()=>Response.json({data}));
 const models=JSON.parse(out.content).providers.bridge.models;
 expect(models.find((m:any)=>m.id==='missing-limit').maxTokens).toBe(32768);
 expect(models.find((m:any)=>m.id==='new-model').maxTokens).toBe(32768);
 expect(models.find((m:any)=>m.id==='explicit-limit').maxTokens).toBe(32768);
 expect((await discoverConfigured(rt2,out.content,AbortSignal.timeout(5000),async()=>Response.json({data}))).content).toBe(out.content);
 const mixed=JSON.stringify({providers:{bridge:{baseUrl,api,models:[{id:'known-a',maxTokens:16384},{id:'known-b',maxTokens:32768},{id:'unknown'}]}}});
 const unchanged=await discoverConfigured(rt2,mixed,AbortSignal.timeout(5000),async()=>Response.json({data}));
 expect(JSON.parse(unchanged.content).providers.bridge.models.find((m:any)=>m.id==='unknown').maxTokens).toBeUndefined();
});

it('fills only missing standard windows, not opt-in maximums or owner values',async()=>{
 const data=[{id:'old',context_window:272000,max_context_window:872000},{id:'fresh',context_window:262144},{id:'maximum',max_context_window:872000},{id:'tiny',context_window:128},{id:'bad',context_window:'99999'},{id:'huge',context_window:1e10}];
 const run=(original:string)=>discoverConfigured(rt,original,AbortSignal.timeout(5000),async()=>Response.json({data}));
 const first=await run(text);
 expect(JSON.parse(first.content).providers.bridge.models).toEqual([{...config.providers.bridge.models[0],contextWindow:272000},{id:'fresh',contextWindow:262144},{id:'maximum'},{id:'tiny'},{id:'bad'},{id:'huge'}]);
 data[0].context_window=500000;
 expect((await run(first.content)).content).toBe(first.content);
});

it('retains declared image inputs independently of context and respects an explicit text-only profile',async()=>{
 const original=JSON.stringify({providers:{bridge:{...config.providers.bridge,models:[{id:'old',contextWindow:872000},{id:'manual',input:['text']}]}}});
 const data=['old','manual','new'].map(id=>({id,input_modalities:['text','image']}));
 const result=await discoverConfigured(rt,original,AbortSignal.timeout(5000),async()=>Response.json({data}));
 expect(JSON.parse(result.content).providers.bridge.models).toEqual([{id:'old',contextWindow:872000,input:['text','image']},{id:'manual',input:['text']},{id:'new',input:['text','image']}]);
});
it('accepts a valid catalogue that takes longer than the old 3.5 second timeout', async () => {
 const request: typeof fetch = async (_url, options) => new Promise((resolve,reject) => {
   const timer = setTimeout(() => resolve(Response.json({data:[{id:'slow-model'}]})), 3700);
   options?.signal?.addEventListener('abort', () => { clearTimeout(timer); reject(options.signal?.reason); }, {once:true});
 });
 const result = await discoverConfigured(rt,text,AbortSignal.timeout(8000),request);
 expect(result.errors).toEqual([]);
 expect(JSON.parse(result.content).providers.bridge.models).toContainEqual({id:'slow-model'});
}, 9000);
