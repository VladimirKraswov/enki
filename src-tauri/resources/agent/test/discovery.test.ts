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
