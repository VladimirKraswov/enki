import {it,expect} from 'vitest';
import {modelInfo} from '../src/models/catalog.ts';
import {createModelRuntime,findModel} from '../src/sdk/adapter.ts';
import {tempDir} from './helpers.ts';
import {writeFileSync} from 'node:fs';
import path from 'node:path';

it('Qwen4 has an independent Hub credential and only native efforts, even when asleep',async()=>{
  const agentDir=tempDir('qwen4-catalog'),provider='local-qwen4',id='qwen4-35b-a3b';
  writeFileSync(path.join(agentDir,'models.json'),JSON.stringify({providers:{[provider]:{api:'openai-completions',baseUrl:'http://127.0.0.1:9/v1',compat:{maxTokensField:'max_tokens',supportsDeveloperRole:false,supportsReasoningEffort:true,supportsStore:false,supportsStrictMode:false},models:[{id,name:'Qwen4 35B A3B · V100',contextWindow:1048576,maxTokens:65536,input:['text','image'],reasoning:true,thinkingLevelMap:{off:'none',minimal:null,low:'low',medium:null,high:'high',xhigh:'xhigh',max:null},samplingParams:{temperature:1,top_p:0.95,top_k:20},cost:{input:0,output:0,cacheRead:0,cacheWrite:0}},{id:'cad-engineer',name:'CAD-инженер · V100',contextWindow:32768,maxTokens:8192,input:['text','image'],reasoning:false,samplingParams:{temperature:0.6,top_p:0.95,top_k:20},cost:{input:0,output:0,cacheRead:0,cacheWrite:0}}]}}}));
  const rt=await createModelRuntime({agentDir,allowNetwork:false,credentials:{kind:'memory'}});
  expect(rt.getProviders().some(p=>p.id===provider)).toBe(true);
  await rt.setRuntimeApiKey(provider,'fixture-only');
  const cad=modelInfo(findModel(rt,provider,'cad-engineer')!);
  expect(cad.name).toBe('CAD-инженер · V100');
  expect(cad.limit).toMatchObject({context:32768,output:8192});
  expect(cad.capabilities?.input?.image).toBe(true);
  expect(cad.variants).toBeNull();
  const selected=findModel(rt,provider,id)!;expect(selected).toBeDefined();
  const dto=modelInfo(selected);expect(Object.keys(dto.variants??{})).toEqual(['off','low','high','xhigh']);
  expect(dto.limit).toMatchObject({context:1048576,output:65536});expect(dto.capabilities?.input?.image).toBe(true);
});
