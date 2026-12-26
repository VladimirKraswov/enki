import {it,expect,vi} from 'vitest';
import {harness,newSession,promptCommand} from '../helpers.ts';
import {fauxAssistantMessage} from '../../src/sdk/testing.ts';
import {claimWorkshop} from '../../src/sessions/workshop-turn.ts';
import {resolveHubTarget,boundedHubToolResult} from '../../src/extensions/hub-exchange.ts';
import type {Broker} from '../../src/control/broker.ts';

it('refuses a competing Workshop before inference, projects the remote outcome and releases the exact turn',async()=>{
 const calls:Array<Record<string,string>>=[];let busy=true,seen='';
 const broker={kind:'supervisor',available:()=>true,call:async(method:string,p:{path?:string;body:Record<string,string>})=>{
  if(method==='hub.identity')return {scope:'hub'};
  if(p.path==='workshop/lock'){
   calls.push(p.body);return {granted:!busy,device:'A',lock:{name:'B'},history:[{device:'B',name:'B',task:'Previous work',reply:'remote-checkpoint',state:'completed'}]};
  }
  if(p.path==='workshop/presence')return {};
  return null;
 }} as unknown as Broker;
 const h=await harness({broker});try{
  const dir=h.project('workshop'),id=await newSession(h,dir,{workshop:true,model:h.model()});
  h.scripted.setResponses([async context=>{seen=JSON.stringify(context.messages);return fauxAssistantMessage('answer-A');}]);
  await h.command(promptCommand(h,'busy',id,dir,'request'));expect((await h.waitReceipt('busy',['rejected'])).error).toContain('Мастерская уже работает: B');expect(h.scripted.calls()).toBe(0);
  busy=false;await h.command(promptCommand(h,'ok',id,dir,'task-A'));await h.waitReceipt('ok',['completed']);
  expect(seen).toContain('remote-checkpoint');expect(seen).not.toContain(calls[1].turn);
  expect(calls[1]).toMatchObject({mode:'acquire',session:id,task:'task-A'});
  expect(calls[2]).toMatchObject({mode:'release',turn:calls[1].turn,state:'completed',reply:'answer-A'});
  expect(calls).toHaveLength(3);
 }finally{await h.stop();}
});
it('stops on renewal loss and cancels renewal after settlement',async()=>{
 vi.useFakeTimers();try{
  const lost=vi.fn(),requests:string[]=[];
  const broker={call:async(method:string,p:{body:{mode:string}})=>{if(method==='hub.identity')return {scope:'s'};requests.push(p.body.mode);return {granted:p.body.mode!=='renew',history:[]};}} as unknown as Broker;
  const turn=await claimWorkshop(broker,'sid','task',lost);await vi.advanceTimersByTimeAsync(31000);expect(lost).toHaveBeenCalledOnce();expect(turn.valid()).toBe(false);
  await turn.finish('cancelled');await vi.advanceTimersByTimeAsync(120000);expect(requests).toEqual(['acquire','renew','release']);
 }finally{vi.useRealTimers()}
});
it('resolves by flag, not a spoofed title and keeps mail passive',()=>{
 const overview={devices:[{name:'A',id:'a',overview:{sessions:[{id:'fake',title:'Мастерская'},{id:'real',title:'Other',workshop:true}]}}]};
 expect(resolveHubTarget(overview,'a',undefined,'Мастерская').session).toBe('real');
 expect(boundedHubToolResult('send',{accepted:true}).result).toMatchObject({taskCreated:false});
});
