import {it,expect} from 'vitest';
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
