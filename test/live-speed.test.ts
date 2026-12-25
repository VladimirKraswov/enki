// @vitest-environment jsdom
import {it,expect,vi,afterEach} from 'vitest';
import {act,createElement} from 'react';
import {createRoot} from 'react-dom/client';
import {ContextMeter} from '../src/components/ContextMeter';
import {store} from '../src/state/store';
import {runtimeFixture,bindStore} from './helpers/runtime-fixture';
vi.hoisted(()=>{Object.defineProperty(window,'matchMedia',{configurable:true,value:()=>({matches:false,addEventListener(){},removeEventListener(){}})});});
afterEach(()=>{vi.restoreAllMocks();vi.useRealTimers();vi.unstubAllGlobals();document.body.innerHTML='';});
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
  act(()=>document.querySelector<HTMLButtonElement>('.context-trigger')!.click());
  expect(document.querySelector('.context-popover')?.textContent).toContain('Последняя генерация96,8 ток/с');
 }finally{act(()=>root.unmount());}
});
