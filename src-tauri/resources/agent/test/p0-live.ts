// Opt-in only. Never load credentials or user sessions in the test worker.
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {pipeline} from 'node:stream/promises';
import type {Broker} from '../src/control/broker.ts';
import {scriptedRuntime} from '../src/sdk/testing.ts';
import {tempDir} from './temp-files.ts';

export async function liveFixture(cases:readonly string[],phase:'P0'|'P2'='P0'){
  const dir=process.env[`ENKI_${phase}_DIR`];
  const limit=phase==='P2'?24:40, duration=phase==='P2'?1780000:890000;
  if(process.env[`ENKI_${phase}_RUN`]!=='approved-once'||!dir||!path.isAbsolute(dir))throw Error('Explicit run required');
  const report=path.join(dir,'results.jsonl');
  const config=JSON.parse(fs.readFileSync(path.join(dir,'fixture.json'),'utf8'));
  const upstream=new URL(config.loopback), hub=new URL(config.hub);
  if(!/^http:\/\/127\.0\.0\.1:\d+\/v1$/.test(upstream.href)||hub.protocol!=='https:'||hub.origin+'/'!==hub.href)throw Error('Invalid endpoints');
  const providerID='local-qwen',modelID='qwen38-flash-next',model={providerID,modelID,variant:'medium'};
  const ca=fs.readFileSync(path.join(dir,'hub.crt'));
  const resume=phase==='P0'&&process.env.ENKI_P0_RESUME==='remaining-only';
  const previous:Array<{id:string;pass:boolean;requests:number}> = resume ? fs.readFileSync(report,'utf8').trim().split('\n').map(line=>JSON.parse(line)) : [];
  if(previous.length>=cases.length || previous.some((r,i)=>r.id!==cases[i]||typeof r.pass!=='boolean'||!Number.isSafeInteger(r.requests)||r.requests<1||r.requests>8))throw Error('Invalid checkpoint');
  const remaining=resume?Math.floor(duration-(Date.now()-fs.statSync(report).birthtimeMs)):duration;
  if(remaining<=0||remaining>duration)throw Error('Deadline expired');
  const scope=randomUUID(),deadline=AbortSignal.timeout(remaining);
  const remote=(route:string,body:unknown,signal?:AbortSignal)=>new Promise<any>((resolve,reject)=>{
    const req=https.request(new URL('/api/model-services/'+route,hub),{ca,method:body?'POST':'GET',signal:AbortSignal.any([signal??deadline,AbortSignal.timeout(10000)]),headers:{'Content-Type':'application/json','X-Enki-Device-Name':config.label,'X-Enki-Platform':process.platform}},res=>{
      let raw='';res.setEncoding('utf8');res.on('data',chunk=>{raw+=chunk;if(raw.length>1024*1024)req.destroy(Error('oversize'));});
      res.on('end',()=>{try{if(res.statusCode!==200)throw Error();resolve(JSON.parse(raw));}catch{reject(Error('Hub '+route+' '+res.statusCode));}});
    });req.on('error',reject);req.end(body?JSON.stringify(body):undefined);
  });
  const binding={providerID,modelID,agent:'pi'};
  const catalog=await remote('catalog',null);
  if(!catalog.routes.some((r:typeof binding & {target:string})=>r.providerID===providerID&&r.modelID===modelID&&r.agent==='pi'&&r.target===modelID))throw Error('No exact Hub route');
  const ready=async()=>{
    const status=await remote('inspect',binding);
    if(!status.ready||status.active_model!==modelID||status.active_requests!==0)throw Error('Qwen unavailable or busy');
  };
  await ready();
  const headers = {Authorization:`Bearer ${config.loopbackKey}`};
  const served=await fetch(upstream+'/models',{headers,redirect:'error',signal:AbortSignal.timeout(5000)}).then(r=>r.json()) as {data:{id:string;max_model_len:number}[]};
  if(!served.data.some(m=>m.id===modelID&&m.max_model_len===262144))throw Error('Unexpected model');
  const leases=new Set<string>();
  const broker:Broker={kind:'supervisor',available:()=>true,async call<T>(method:string,p:Record<string,unknown>,signal?:AbortSignal){
    if(method==='hub.identity')return {scope} as T;
    if(method!=='hub.request'||p.scope!==scope||!/^model-services\/(catalog|prepare|status|release)$/.test(String(p.path)))throw Error('Not permitted');
    const route=String(p.path).split('/')[1], body=p.body as Record<string,string>;
    if(route==='prepare'){
      if(body.providerID!==providerID||body.modelID!==modelID||body.agent!=='pi'||body.mode!=='run')throw Error('Unexpected route');
      await ready();
    }
    const result=await remote(route,body,signal);
    if(route==='release')leases.delete(body.ticket);
    if(route==='prepare'||route==='status'){
      if(result.ready&&result.active_model===modelID&&result.target_model===modelID&&result.operation_id) leases.add(result.operation_id);
      else leases.clear();
    }
    return result as T;
  }};
  if(!resume)fs.writeFileSync(report,'',{flag:'wx',mode:0o600});
  let count=previous.reduce((n,r)=>n+r.requests,0),turn=0,notify=()=>{},active=false;
  const secret=randomUUID();
  const server=http.createServer(async(req,res)=>{
    const abort=new AbortController();res.on('close',()=>abort.abort());
    try{
      if(req.method!=='POST'||req.url!=='/v1/chat/completions'||req.headers.authorization!=='Bearer '+secret||!leases.size||active||deadline.aborted||count>=limit||turn>=8)throw Error();
      let raw='';req.setEncoding('utf8');for await(const chunk of req){raw+=chunk;if(raw.length>1000000)throw Error();}
      const payload=JSON.parse(raw);
      if(payload.model!==modelID||active||!leases.size||count>=limit||turn>=8)throw Error();
      count++;turn++;active=true;
      try {
        const signal=AbortSignal.any([deadline,abort.signal,AbortSignal.timeout(phase==='P2'?240000:90000)]);
        const response=await fetch(upstream+'/chat/completions',{method:'POST',signal,redirect:'error',headers:{...headers,'Content-Type':'application/json'},body:raw});
        if(!response.ok||!response.body)throw Error();
        res.writeHead(200,{'Content-Type':'text/event-stream'});res.flushHeaders();notify();
        await pipeline(response.body,res);
      } finally {active=false;}
    }catch{if(!res.headersSent)res.writeHead(403);res.end();}
  });
  await new Promise<void>((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve));
  const close=async()=>{server.close();server.closeAllConnections();for(const ticket of leases)await remote('release',{ticket},AbortSignal.timeout(6000));};
  try {
    const port=(server.address() as {port:number}).port,agent=tempDir('p0-model');
    const supplied=config.model;
    if(supplied.id!==modelID||supplied.contextWindow!==262144||supplied.maxTokens!==16384||!supplied.reasoning)throw Error('Model mismatch');
    const {id,contextWindow,maxTokens,reasoning,thinkingLevelMap,samplingParams,input}=supplied;
    const provider={api:'openai-completions',baseUrl:`http://127.0.0.1:${port}/v1`,compat:config.compat,models:[{id,contextWindow,maxTokens,reasoning,thinkingLevelMap,samplingParams,input}]};
    fs.writeFileSync(path.join(agent,'models.json'),JSON.stringify({providers:{[providerID]:provider}}));
    const scripted=await scriptedRuntime(agent);
    await scripted.modelRuntime.setRuntimeApiKey(providerID,secret);
    if(!scripted.modelRuntime.getModel(providerID,modelID))throw Error('Profile rejected');
    return {previous,broker,scripted,model,count:()=>count,close,begin(_id:string,start:()=>void){deadline.throwIfAborted();turn=0;notify=start;},record(row:unknown){fs.appendFileSync(report,JSON.stringify(row)+'\n');}};
  }catch(error){await close();throw error;}
}
