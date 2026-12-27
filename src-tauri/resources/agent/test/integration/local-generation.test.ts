import {it,expect} from 'vitest';
import {createServer} from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import {checkModelAccess} from '../../src/models/check.ts';
import {scriptedRuntime} from '../../src/sdk/testing.ts';
import {harness,tempDir,newSession,promptCommand,stream} from '../helpers.ts';

it('real SDK: 128K Glimmer Low, no numeric budget, truncated writes never run and retries stop',async()=>{
  const provider='local-glimmer',id='muse-glimmer-1.5-30b-nvfp4';
  const seen:Record<string,unknown>[]=[];
  const server=createServer(async(req,res)=>{
    let raw='';for await(const chunk of req)raw+=chunk;
    const body=JSON.parse(raw);seen.push(body);
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    const delta=seen.length<=2?{tool_calls:[{index:0,id:`call_${seen.length}`,type:'function',function:{name:'write',arguments:JSON.stringify({path:'must-not-exist',content:'cut'})}}]}:{content:'unexpected'};
    const chunk=(delta:object,finish_reason:string|null)=>`data: ${JSON.stringify({id:'fixture',object:'chat.completion.chunk',created:1,model:id,choices:[{index:0,delta,finish_reason}],...(finish_reason?{usage:{prompt_tokens:100,completion_tokens:42,completion_tokens_details:{reasoning_tokens:12}}}:{})})}\n\n`;
    res.end(chunk({role:'assistant',...delta},null)+chunk({},seen.length<=2?'length':'stop')+'data: [DONE]\n\n');
  });
  await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
  const addr=server.address();if(!addr||typeof addr==='string')throw Error('no fixture address');
  const agent=tempDir('generation');
  fs.writeFileSync(path.join(agent,'models.json'),JSON.stringify({providers:{[provider]:{api:'openai-completions',apiKey:'local',baseUrl:`http://127.0.0.1:${addr.port}/v1`,compat:{maxTokensField:'max_tokens',supportsDeveloperRole:false,supportsReasoningEffort:true},models:[{id,contextWindow:1048576,maxTokens:131072,reasoning:true,thinkingLevelMap:{low:'low',medium:'medium',high:'high',xhigh:'xhigh',off:null}}]}}}));
  const scripted=await scriptedRuntime(agent);const h=await harness({scripted});
  const dir=h.project('generation'),sessionID=await newSession(h,dir),client=stream(h,`directory=${encodeURIComponent(dir)}`);
  try{
    await client.hello;
    const command=promptCommand(h,'generation-test',sessionID,dir,'Write the fixture file',{providerID:provider,modelID:id,variant:'low'});
    const receipt=await h.command(command);expect(receipt.body.state,JSON.stringify(receipt.body)).not.toBe('rejected');
    const end=await h.waitReceipt(command.id,['cancelled','failed','completed']);
    expect(end.state).toBe('cancelled');
    await client.waitFor(e=>e.sessionID===sessionID&&e.event.type==='session.idle',3000);
    expect(seen).toHaveLength(2);
    for(const body of seen){expect(body).toMatchObject({max_tokens:131072,reasoning_effort:'low'});expect(body).not.toHaveProperty('reasoning_budget_tokens');}
    expect(fs.existsSync(path.join(dir,'must-not-exist'))).toBe(false);
    const samples=client.events.filter(e=>e.event.type==='session.generation').map(e=>e.event.properties);
    expect(samples.at(-1)).toMatchObject({sessionID,sample:{cap:131072,calls:2,limits:2,retries:1,output:42,reasoning:12,stopped:true}});
    await checkModelAccess(scripted.modelRuntime,{providerID:provider,modelID:id,cwd:dir,agentDir:agent,settings:{},signal:AbortSignal.timeout(5000)});
    expect(seen.at(-1)).toMatchObject({max_tokens:2048,reasoning_effort:'low'});
  }finally{client.close();await client.closed;await h.stop();server.closeAllConnections();server.close();}
});
