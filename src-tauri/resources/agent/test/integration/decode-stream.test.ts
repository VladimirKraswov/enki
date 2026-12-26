import {expect,it} from 'vitest';
import {scriptedRuntime,fauxAssistantMessage} from '../../src/sdk/testing.ts';
import {harness,tempDir,newSession,promptCommand,stream} from '../helpers.ts';

it('delivers live and final decode for the actual assistant through the directory SSE stream',async()=>{
 const scripted=await scriptedRuntime(tempDir('speed'),{tokensPerSecond:150});
 const h=await harness({scripted});
 try{
  const dir=h.project('speed'),sessionID=await newSession(h,dir),client=stream(h,`directory=${encodeURIComponent(dir)}`);
  await client.hello;
  scripted.setResponses([fauxAssistantMessage('speed '.repeat(120))]);
  await h.command(promptCommand(h,'speed-test',sessionID,dir,'test'));
  await h.waitReceipt('speed-test',['completed']);
  await client.waitFor(e=>e.sessionID===sessionID&&e.event.type==='session.idle');
  const samples=client.events.filter(e=>e.event.type==='session.decode').map(e=>e.event.properties);
  expect(samples[0]).toMatchObject({estimated:true,sessionID,providerID:h.model().providerID,modelID:h.model().modelID});
  expect(samples.at(-1)).toMatchObject({estimated:false,sessionID,providerID:h.model().providerID,modelID:h.model().modelID});
  for(const sample of samples)expect(sample.tps).toBeGreaterThan(0);
  client.close();await client.closed;
 }finally{await h.stop();}
});
