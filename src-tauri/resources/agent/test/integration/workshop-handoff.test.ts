import {it,expect,afterEach} from 'vitest';
import {gate,promptCommand,harness,newSession,type Harness} from '../helpers.ts';
import {hubExchangeTool,boundedHubToolResult} from '../../src/extensions/hub-exchange.ts';
import {fauxAssistantMessage} from '../../src/sdk/testing.ts';
let h:Harness;
afterEach(async()=>{await h?.stop();});
async function setup(){
  h=await harness();const dir=h.project('source'),source=await newSession(h,dir);
  const dest=h.project('workshop');const fake=await newSession(h,dir,{title:'Мастерская'});
  const tool=hubExchangeTool(h.runtime.config.broker,source,undefined,h.runtime);
  const request={action:'workshop' as const,requestId:'bug-1',text:'Тест: PNG не виден'};
  return {dest,fake,source,tool,request};
}
it('marks diagnostics as log only, never a started job',()=>{
  expect(boundedHubToolResult('log',{accepted:true}).text).toContain('Задача в Мастерской не создана');
});
it('runs once in the flagged local workshop without remote overview or a title guess',async()=>{
  const {dest,tool,request,fake}=await setup();
  const sid=await newSession(h,dest,{workshop:true,model:h.model()});
  h.scripted.setResponses([fauxAssistantMessage('Проверено')]);
  const result=await tool.execute('call-1',request);const row=JSON.parse(result.content[0].text);
  expect(row.sessionID).toBe(sid);expect(row.sessionID).not.toBe(fake);
  expect((await h.waitReceipt(row.commandID,['completed','failed'])).state).toBe('completed');
  const duplicate=await tool.execute('call-2',request);
  expect(JSON.parse(duplicate.content[0].text)).toMatchObject({state:'completed',sessionID:sid});
  await expect(tool.execute('call-3',{...request,text:'Иная проблема'})).rejects.toThrow(/друг/iu);
  expect(h.scripted.calls()).toBe(1);
});
it('queues visibly while the workshop is busy, drains once, and reports status without replay',async()=>{
  const {dest,tool,request}=await setup();const sid=await newSession(h,dest,{workshop:true,model:h.model()});
  const hold=gate();h.scripted.setResponses([async()=>{await hold.wait;return fauxAssistantMessage('Первый ход');},fauxAssistantMessage('Разбор')]);
  await h.command(promptCommand(h,'busy',sid,dest,'Первое поручение'));await h.waitReceipt('busy',['running']);
  const status=async()=>JSON.parse((await tool.execute('status',{action:'workshop',requestId:request.requestId})).content[0].text);
  try{
    await tool.execute('call',request);expect(await status()).toMatchObject({sessionID:sid,state:'queued',commandID:null});
    expect(h.runtime.queue.state(sid).items.map(i=>i.text)).toEqual([expect.stringContaining(request.text)]);
    await tool.execute('retry',request);expect(h.runtime.queue.state(sid).items).toHaveLength(1);
  }finally{hold.open();}
  await h.waitReceipt('busy',['completed']);
  await expect.poll(async()=> (await status()).state).toBe('completed');expect(h.scripted.calls()).toBe(2);
});
it('does not route by title, select another device or resume a paused queue',async()=>{
  const {dest,tool,request}=await setup();
  await expect(tool.execute('call',request)).rejects.toThrow(/Мастерск/iu);
  const sid=await newSession(h,dest,{workshop:true,model:h.model()});
  h.runtime.queue.importItem(sid,dest,{id:'held',text:'остановлено',parts:[],model:h.model(),state:'ready'},'пауза');
  await expect(tool.execute('call',request)).rejects.toThrow(/приостанов/iu);
  expect(h.runtime.queue.state(sid).armed).toBe(false);expect(h.runtime.queue.state(sid).items).toHaveLength(1);
  await newSession(h,dest,{workshop:true,model:h.model()});
  await expect(tool.execute('call',request)).rejects.toThrow(/Мастерск/iu);expect(h.scripted.calls()).toBe(0);
});
