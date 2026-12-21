import {expect,it} from 'vitest';
import {contextInfo} from '../services/hub/remote-context.js';
const model={providerID:'p',id:'m'};
const overview={providers:{all:[{id:'p',models:{m:{limit:{context:1000,budget:{triggerTokens:800}}}}}]}};
const message=(used:number,id='m',summary=false)=>({info:{role:'assistant',modelID:id,providerID:'p',tokens:{total:used},summary}});
it('uses Runtime context and clamps only the visual percentage',()=>{
  expect(contextInfo({info:{model},context:{tokens:250,contextWindow:1000}},overview,null)).toMatchObject({used:250,limit:1000,percent:25,source:'runtime',warning:false});
  expect(contextInfo({info:{model},context:{tokens:1200,contextWindow:1000}},overview,null)).toMatchObject({used:1200,percent:100,warning:true});
});
it('uses the last measured reply, never the sum of previous turns',()=>{
  expect(contextInfo({info:{model},messages:[message(100),message(300)]},overview,null)).toMatchObject({used:300,percent:30,source:'measured'});
});
it('does not reuse measurements from another model or before a summary',()=>{
  expect(contextInfo({info:{model},messages:[message(100),message(400,'other')]},overview,null).used).toBeNull();
  expect(contextInfo({info:{model},messages:[message(100),message(700,'m',true)]},overview,null).used).toBeNull();
  expect(contextInfo({info:{model},context:{tokens:null,contextWindow:1000},messages:[message(800)]},overview,null).used).toBeNull();
});
it('keeps missing data unknown instead of reporting zero percent',()=>{
  expect(contextInfo(null,overview,null)).toMatchObject({used:null,limit:null,percent:null});
  expect(contextInfo({info:{model}},overview,null)).toMatchObject({used:null,limit:1000,percent:null});
});
