import {it,expect} from 'vitest';
import {scriptedRuntime} from '../src/sdk/testing.ts';
import {modelInfo} from '../src/models/catalog.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {applyPendingContext,contextPlan,plannedContext} from '../src/models/pending-context.ts';
const catalog = {providers:{bridge:{models:[{id:'new'},{id:'normal',maxTokens:32768,contextWindow:500000},{id:'override',baseUrl:'https://example.invalid'}]},other:{models:[{id:'new',contextWindow:262144}]}}};
const original = JSON.stringify(catalog);
it('applies an exact local request once, with backup, preserving other fields and routes',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'enki-limits-'));
  try {
    const file=path.join(dir,'models.json'), request=path.join(dir,'pending-context.json');
    fs.writeFileSync(file,original);
    fs.writeFileSync(request,JSON.stringify(contextPlan(original,'bridge',{new:872000,normal:872000})));
    expect(applyPendingContext(dir)).toBe('applied');
    expect(applyPendingContext(dir)).toBe('absent');
    expect(JSON.parse(fs.readFileSync(file,'utf8'))).toEqual({providers:{...catalog.providers,bridge:{models:[{id:'new',contextWindow:872000},{id:'normal',maxTokens:32768,contextWindow:872000},catalog.providers.bridge.models[2]]}}});
    expect(fs.readFileSync(path.join(dir,fs.readdirSync(dir).find(n=>n.startsWith('models.json.backup-'))!),'utf8')).toBe(original);
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});
it('applies a reviewed request to a profile that changed since it was written',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'enki-limits-'));
  try {
    const file=path.join(dir,'models.json'), request=path.join(dir,'pending-context.json');
    fs.writeFileSync(file,original);
    fs.writeFileSync(request,JSON.stringify(contextPlan(original,'bridge',{new:872000})));
    const changed=JSON.parse(original); changed.providers.other.models.push({id:'session-adopted',contextWindow:262144});
    fs.writeFileSync(file,JSON.stringify(changed,null,2)+'\n');
    expect(applyPendingContext(dir)).toBe('applied');
    const after=JSON.parse(fs.readFileSync(file,'utf8'));
    expect(after.providers.bridge.models[0].contextWindow).toBe(872000);
    expect(after.providers.other.models.at(-1)).toEqual({id:'session-adopted',contextWindow:262144});
    expect(fs.existsSync(request)).toBe(false);
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});
it('exposes the repaired image capability through the pinned SDK and provider catalogue',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'vision-catalogue-'));
 try{
  const file=path.join(dir,'models.json'),id='gpt-6.3-astra',provider='kz-codex';
  const text=JSON.stringify({providers:{[provider]:{api:'openai-responses',baseUrl:'http://127.0.0.1:1/v1',apiKey:'fixture',models:[{id,contextWindow:872000}]}}});
  fs.writeFileSync(file,text);
  const before=await scriptedRuntime(dir);
  expect(modelInfo(before.modelRuntime.getModel(provider,id)!)).toMatchObject({capabilities:{input:{image:false}}});
  fs.writeFileSync(path.join(dir,'pending-vision.json'),JSON.stringify(contextPlan(text,provider,{},id)));
  expect(applyPendingContext(dir,'pending-vision.json')).toBe('applied');
  const after=await scriptedRuntime(dir);
  expect(modelInfo(after.modelRuntime.getModel(provider,id)!)).toMatchObject({capabilities:{input:{image:true,text:true}},limit:{context:872000}});
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
it('applies image support once on the verified profile only, preserving owner limits and blocking stale or explicit settings',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'vision-plan-'));
 try{
  const file=path.join(dir,'models.json'),request=path.join(dir,'pending-vision.json');
  const base={id:'astra',contextWindow:872000};
  const text=JSON.stringify({providers:{bridge:{api:'openai-responses',models:[base]}}});
  fs.writeFileSync(request,JSON.stringify(contextPlan(text,'bridge',{},'astra')));
  fs.writeFileSync(file,text+' ');expect(applyPendingContext(dir,'pending-vision.json')).toBe('rejected');
  fs.writeFileSync(file,text);expect(applyPendingContext(dir,'pending-vision.json')).toBe('applied');
  expect(JSON.parse(fs.readFileSync(file,'utf8')).providers.bridge.models).toEqual([{...base,input:['text','image']}]);
  expect(applyPendingContext(dir,'pending-vision.json')).toBe('absent');
  for(const extra of [{input:['text']},{baseUrl:'https://other.invalid'},{headers:{}}]){
   const profile=JSON.stringify({providers:{bridge:{api:'openai-responses',models:[{...base,...extra}]}}});
   expect(()=>plannedContext(profile,contextPlan(profile,'bridge',{},'astra'))).toThrow();
  }
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
it('rejects the entire request on any unknown, overridden, smaller or invalid window',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'enki-limits-'));
  try {
    const file=path.join(dir,'models.json'), request=path.join(dir,'pending-context.json');
    fs.writeFileSync(file,original);
    fs.writeFileSync(request,JSON.stringify(contextPlan(original,'bridge',{absent:872000})));
    expect(applyPendingContext(dir)).toBe('rejected');
    expect(fs.readFileSync(file,'utf8')).toBe(original);
    expect(fs.existsSync(request)).toBe(true);
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
  for(const [id,value] of Object.entries({unknown:872000,normal:400000,override:872000,new:3000000,tiny:1}))
    expect(()=>plannedContext(original,contextPlan(original,'bridge',{new:872000,[id]:value}))).toThrow();
});
