// @vitest-environment jsdom
import {it,expect,vi,afterEach} from 'vitest';
import {act,createElement} from 'react';
import {createRoot} from 'react-dom/client';
import {ContextMeter} from '../src/components/ContextMeter';
import {store} from '../src/state/store';
import {runtimeFixture,bindStore} from './helpers/runtime-fixture';
vi.hoisted(()=>{Object.defineProperty(window,'matchMedia',{configurable:true,value:()=>({matches:false,addEventListener(){},removeEventListener(){}})});});
afterEach(()=>{vi.restoreAllMocks();vi.useRealTimers();vi.unstubAllGlobals();document.body.innerHTML='';});
it('scopes actual generation counts to the matching chat and model and ignores malformed data',()=>{
 const sessionID='generation-counts', model={providerID:'local-qwen',modelID:'qwen38-flash-next'};
 bindStore(store,runtimeFixture(),{activeSessionId:sessionID,directory:'/fixture'});
 const sample={calls:2,limits:1,retries:1,repeats:0,output:2400,reasoning:400,cap:65536,elapsed:3000,stopped:false};
 const send=(value:object)=>(store as unknown as {handleEvent(e:object):void}).handleEvent({type:'session.generation',properties:{sessionID,...model,sample:value}});
 send(sample);send({...sample,output:-1});send({...sample,private:'ignored'});
 expect(store.generationSample(sessionID,model.providerID,model.modelID)).toEqual(sample);
 expect(store.generationSample('other',model.providerID,model.modelID)).toBeUndefined();
 expect(store.generationSample(sessionID,'local-glimmer','muse-glimmer-1.5-30b-nvfp4')).toBeUndefined();
});
it('clears current speed on silence, tool execution and idle; final usage belongs in details only',()=>{
 vi.useFakeTimers();vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);vi.stubGlobal('ResizeObserver',class{observe(){} unobserve(){} disconnect(){}});
 const sessionID='live-rate',model={providerID:'local-qwen',modelID:'qwen38-flash-next'};
 bindStore(store,runtimeFixture(),{activeSessionId:sessionID,directory:'/fixture'});
 vi.spyOn(store,'getModelChoice').mockReturnValue(model);
 const send=(type:string,properties:object)=>act(()=>{(store as unknown as {handleEvent(e:object):void}).handleEvent({type,properties});});
 const root=createRoot(document.body.appendChild(document.createElement('div')));
 const speed=()=>document.querySelector('.decode-rate')?.textContent;
 const tick=()=>send('session.decode',{sessionID,...model,tps:80,estimated:true});
 try{
  act(()=>root.render(createElement(ContextMeter)));tick();expect(speed()).toContain('≈80');
  act(()=>vi.advanceTimersByTime(3000));expect(speed()).toBeUndefined();
  tick();send('session.idle',{sessionID:'other'});expect(speed()).toContain('≈80');
  send('message.part.updated',{part:{sessionID,messageID:'m',id:'t',type:'tool',tool:'bash',state:{status:'running'}}});expect(speed()).toBeUndefined();
  tick();send('session.idle',{sessionID});expect(speed()).toBeUndefined();
  send('session.decode',{sessionID,...model,tps:96.8,estimated:false});expect(speed()).toBeUndefined();
  const last=()=>document.querySelector('.decode-last')?.textContent;
  expect(last()).toBe('Последняя: 96,8 ток/с');
  tick();expect(last()).toBeUndefined();expect(speed()).toContain('≈80');
  act(()=>vi.advanceTimersByTime(2100));expect(speed()).toBeUndefined();expect(last()).toBe('Последняя: 96,8 ток/с');
  act(()=>document.querySelector<HTMLButtonElement>('.context-trigger')!.click());
  expect(document.querySelector('.context-popover')?.textContent).toContain('Последняя генерация96,8 ток/с');
  act(()=>vi.advanceTimersByTime(600001));expect(last()).toBeUndefined();
  const glimmer={providerID:'local-glimmer',modelID:'muse-glimmer-1.5-30b-nvfp4'};
  vi.mocked(store.getModelChoice).mockReturnValue(glimmer);
  send('session.performance',{sessionID,...glimmer,requestID:'first',sample:{decode:145}});
  expect(last()).toBe('Последняя: 145 ток/с');
  send('session.performance',{sessionID,...glimmer,requestID:'second',sample:{}});
  expect(last()).toBe('Последняя: 145 ток/с');
  send('session.decode',{sessionID,...glimmer,tps:180,estimated:true});expect(speed()).toContain('≈180');
  send('session.idle',{sessionID});expect(speed()).toBeUndefined();expect(last()).toBe('Последняя: 145 ток/с');
  act(()=>vi.advanceTimersByTime(600001));expect(last()).toBeUndefined();
 }finally{act(()=>root.unmount());}
});
