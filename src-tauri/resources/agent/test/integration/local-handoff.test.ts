import {afterEach,it,expect} from 'vitest';
import {harness,newSession,type Harness,promptCommand,stream} from '../helpers.ts';
import {localAgentTool} from '../../src/extensions/local-agent.ts';
import {fauxAssistantMessage,fauxToolCall,type FauxResponseStep} from '../../src/sdk/testing.ts';
let h:Harness;
afterEach(async()=>{await h?.stop();});
async function setup(){
  h=await harness();
  const owner=await newSession(h,h.project('from'));
  const dir=h.project('to');
  const target=await newSession(h,dir,{title:'Server_2',model:h.model()});
  const tool=localAgentTool(h.runtime,owner);
  const req={action:'prompt' as const,requestKey:'rack',title:'server 2',prompt:'fixture task'};
  const status=()=>tool.execute('check',{action:'status',requestKey:req.requestKey});
  return {owner,dir,target,tool,req,status};
}
it('delivers to the existing local chat as visible user input once and verifies its own turn only',async()=>{
  const {target,tool,req,status}=await setup();
  h.scripted.setResponses([fauxAssistantMessage('private response')]);
  const first=(await tool.execute('send',req)).details;
  expect(first.sessionID).toBe(target);
  expect(first.commandID).toBeTruthy();
  await h.waitReceipt(first.commandID!,['completed']);
  expect((await status()).details.state).toBe('completed');
  expect(JSON.stringify(await status())).not.toContain('private response');
  expect((await tool.execute('retry',req)).details.commandID).toBe(first.commandID);
  await expect(tool.execute('changed',{...req,prompt:'changed'})).rejects.toThrow(/другому/);
  const page=h.runtime.registry.historyPage(h.runtime.catalog.get(target)!,64);
  expect(page.messages.filter(m=>m.info.role==='user').map(m=>m.parts[0].text)).toEqual([req.prompt]);
  expect(h.scripted.calls()).toBe(1);
});
it('queues visibly behind busy work and starts when idle without a second send',async()=>{
  const {target,dir,tool,req,status}=await setup();
  let release!:()=>void; const held=new Promise<void>(resolve=>{release=resolve;});
  h.scripted.setResponses([async()=>{await held;return fauxAssistantMessage('first');},fauxAssistantMessage('second')]);
  const client=stream(h,`directory=${encodeURIComponent(dir)}`);await client.hello;
  await h.command(promptCommand(h,'busy',target,dir,'first task'));
  try {
    await h.waitReceipt('busy',['running']);
    const input={...req,title:'',sessionID:target};
    for(const id of ['send','retry'])expect((await tool.execute(id,input)).details).toMatchObject({state:'queued',position:1,sessionID:target});
    expect(h.runtime.queue.state(target).items.map(i=>i.text)).toEqual([req.prompt]);
    const event=await client.waitFor(e=>e.sessionID===target&&e.event.type==='queue.updated'&&JSON.stringify(e).includes(req.prompt));
    expect(event.directory).toBe(dir);
  } finally {client.close();release();}
  await expect.poll(async()=>(await status()).details.state).toBe('completed');
  expect(h.scripted.calls()).toBe(2);
});
it('does not resume a paused queue, and rejected sends do not consume the key',async()=>{
  const {target,dir,tool,req}=await setup();
  h.runtime.queue.importItem(target,dir,{id:'prior',text:'prior',model:h.model(),parts:[],state:'ready'},'paused');
  await expect(tool.execute('paused',req)).rejects.toThrow(/приостановлена/);
  expect(h.runtime.queue.state(target).items.map(i=>i.id)).toEqual(['prior']);
  expect(h.runtime.queue.state(target).armed).toBe(false);
  h.runtime.queue.remove('prior');
  h.scripted.setResponses([fauxAssistantMessage('ok')]);
  const sent=await tool.execute('send',req);
  await h.waitReceipt(sent.details.commandID!,['completed']);
});
it('a running sender observes actual dispatch through the registered SDK tool, without a Hub mailbox',async()=>{
  const {target,req}=await setup();
  const dir=h.project('sender');
  const parent=await newSession(h,dir,{permission:[{permission:'local_agent',pattern:'*',action:'allow'}]});
  let observed,release!:()=>void;
  const held=new Promise<void>(resolve=>{release=resolve;});
  const respond:FauxResponseStep=async ctx=>{
    const response=ctx.messages.find(m=>'toolCallId' in m&&m.toolCallId==='local-ticket');
    if(response&&'content' in response&&Array.isArray(response.content)&&response.content[0]?.type==='text'){
      observed=JSON.parse(response.content[0].text);
      return fauxAssistantMessage('received');
    }
    await held;return fauxAssistantMessage('target finished');
  };
  h.scripted.setResponses([fauxAssistantMessage([fauxToolCall('local_agent',req,{id:'local-ticket'})],{stopReason:'toolUse'}),respond,respond]);
  try {
    await h.command(promptCommand(h,'sender',parent,dir,'delegate fixture'));
    await h.waitReceipt('sender',['completed']);
    expect(observed).toMatchObject({sessionID:target,state:'running',commandID:expect.any(String)});
  } finally {release();}
  await expect.poll(async()=>(await localAgentTool(h.runtime,parent).execute('check',{action:'status',requestKey:req.requestKey})).details.state).toBe('completed');
  expect(h.scripted.calls()).toBe(3);
});
it('refuses ambiguous, missing and self targets',async()=>{
  const {owner,dir,tool,req}=await setup();
  await newSession(h,dir,{title:'Server 2',model:h.model()});
  await expect(tool.execute('ambiguous',req)).rejects.toThrow(/несколько/i);
  await expect(tool.execute('missing',{...req,title:'unknown'})).rejects.toThrow(/не найден/i);
  await expect(tool.execute('self',{...req,title:'',sessionID:owner})).rejects.toThrow(/самому/);
  expect(h.scripted.calls()).toBe(0);
});
