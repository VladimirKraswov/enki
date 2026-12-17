// Opt-in macOS/Linux/Windows real Chromium transport test; owner profiles are never opened.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const [deps, browsers] = process.argv.slice(2);
assert(deps && path.isAbsolute(deps) && browsers && path.isAbsolute(browsers), 'Pass absolute runtime/current and browsers paths');
const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'enki-projection-')));
const runtime = path.join(root, 'current');
const workspace = path.join(root, 'workspace');
const fixture = http.createServer((req, res) => {
  res.setHeader('Content-Type', 'text/html');
  // Static but nontrivial texture. No external network requests.
  if(req.url==='/dates') return res.end(`<!doctype html><title>Dates</title><style>body{margin:0;height:2400px}dialog{position:fixed;inset:100px auto auto 100px;margin:0;padding:0;border:0}#dates{overflow:auto;height:160px;width:280px}button{display:block;width:100%;height:40px}</style><dialog open><button onclick="this.nextElementSibling.hidden=false">Pick a date</button><div id="dates" hidden>${Array.from({length:28},(_,i)=>`<button>Day ${i+1}</button>`).join('')}</div></dialog>`);
  if(req.url==='/leave') return res.end('<!doctype html><title>Leave</title><button style="width:180px;height:90px" onclick="window.onbeforeunload=()=>true;this.textContent=123">Arm</button>');
  if(req.url==='/modal') return res.end('<!doctype html><title>Dialog</title><dialog style="position:fixed;inset:20px auto auto 20px;margin:0;border:0;padding:0"><button style="width:80px;height:48px" onclick="this.parentNode.close()">×</button></dialog><script>document.querySelector("dialog").showModal()</script>');
  res.end(`<!doctype html><title>${req.url === '/second' ? 'Second' : 'Projection'}</title><style>html,body{margin:0}div{width:2400px;height:1800px;background:repeating-linear-gradient(135deg,#175673 0 9px,#afbd78 9px 17px)}</style><div></div>`);
});
let child, exit, ready;
try {
  await fs.mkdir(runtime); await fs.mkdir(workspace);
  const source = fileURLToPath(new URL('../', import.meta.url));
  for (const name of await fs.readdir(source)) if (name.endsWith('.mjs')) await fs.copyFile(path.join(source,name),path.join(runtime,name));
  await fs.symlink(path.join(deps, 'node_modules'), path.join(runtime, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  child = spawn(process.execPath,[path.join(runtime,'daemon.mjs'),root],{stdio:['pipe','ignore','pipe'],env:{...process.env,OCDESKTOP_BROWSER_OWNER_PIPE:'1',PLAYWRIGHT_BROWSERS_PATH:browsers}});
  exit = once(child, 'exit');
  let stderr=''; child.stderr.on('data',data=>{stderr=(stderr+data).slice(-1000);});
  for (let i = 0; i < 80 && !ready && child.exitCode === null; i++) {
    await pause(100);
    ready = await fs.readFile(path.join(root,'ready.json'),'utf8').then(JSON.parse).catch(()=>undefined);
  }
  assert(ready,stderr || 'no daemon readiness');
  await new Promise(resolve=>fixture.listen(0,'127.0.0.1',resolve));
  const url=`http://127.0.0.1:${fixture.address().port}`;
  const request=async (endpoint,payload,expected=200)=>{
    const response=await fetch(`http://127.0.0.1:${ready.port}/${endpoint}`,{headers:{authorization:`Bearer ${ready.token}`,'content-type':'application/json'},...(payload?{method:'POST',body:JSON.stringify(payload)}:{}),signal:AbortSignal.timeout(8000)});
    const text=await response.text(); assert.equal(response.status,expected, text.slice(0,120));
    return {value:JSON.parse(text),bytes:Buffer.byteLength(text)};
  };
  const rpc=async payload=>{
    const {value}=await request('rpc',payload); assert(!value.error); assert(!value.result?.isError,JSON.stringify(value.result).slice(0,200)); return value.result;
  };
  const session={engine:'pi',sessionID:'fixture'};
  const tool=(name,args)=>rpc({method:'tools/call',workspace,session,params:{name,arguments:args}});
  await rpc({method:'desktop/session',workspace,session,revision:1});
  await tool('browser_navigate',{url});
  let full=await request('view');
  // Wait for the real warm cast and find a byte-identical frame (first direct
  // screenshot and first cast are allowed to encode the same scene differently).
  for(let i=0;i<20;i++) {
    await pause(60);
    const next=await request('monitor-view',{knownImage:full.value.imageKey});
    if (next.value.imageUnchanged) break;
    full=next;
  }
  assert(full.value.image?.length>1000);
  let totalFull=0,totalCompact=0; const samples=[];
  for(let i=0;i<12;i++) {
    const t=performance.now(); const compact=await request('monitor-view',{knownImage:full.value.imageKey}); samples.push(performance.now()-t);
    assert.equal(compact.value.imageUnchanged,true); assert.equal(compact.value.image,undefined);assert.equal(compact.value.pageId,full.value.pageId);
    totalCompact+=compact.bytes; totalFull+=(await request('view')).bytes;
  }
  assert(totalCompact<totalFull/10);
  await request('monitor-view',{knownImage:'invalid'},400);
  const {pageId,revision,url:pageUrl,width,height,instanceId,geometryRevision,scrollRevision,scopeKey}=full.value;
  const t=performance.now();
  await rpc({method:'desktop/wheel',workspace,session,scopeKey,owner:'user', expected:{pageId,revision,url:pageUrl,width,height,instanceId,geometryRevision,scrollRevision},dx:310,dy:180});
  let after;
  for(let i=0;i<20;i++) {
    const {value}=await request('monitor-view',{knownImage:full.value.imageKey});
    if(value.image && !value.stale && value.scrollRevision>scrollRevision) {after=value;break;}
    await pause(35);
  }
  const wheelMs=Math.round(performance.now()-t);
  assert(after?.image && after.imageKey!==full.value.imageKey,'fresh wheel pixels');
  const beforeTab=await tool('browser_evaluate',{function:'() => `${window.scrollX}/${window.scrollY}`'});
  assert.match(JSON.stringify(beforeTab),/310\/180/);
  await tool('browser_tabs',{action:'new'});
  await tool('browser_navigate',{url:url+'/second'});
  const changed=(await request('monitor-view',{knownImage:after.imageKey})).value;
  assert.equal(changed.title,'Second'); assert.notEqual(changed.pageId,pageId); assert(changed.image);
  await tool('browser_navigate',{url:url+'/modal'});
  await pause(150);const modal=(await request('view')).value;
  const expected=Object.fromEntries(['pageId','revision','url','width','height','instanceId','geometryRevision','scrollRevision','imageKey'].map(k=>[k,modal[k]]));
  await rpc({method:'desktop/click',scopeKey:modal.scopeKey,expected,x:60,y:44});
  assert.match(JSON.stringify(await tool('browser_evaluate',{function:'() => document.querySelector("dialog").open ? "still open" : "actually closed"'})),/actually closed/);
  assert.notEqual((await request('view')).value.imageKey,modal.imageKey);
  await tool('browser_navigate',{url:url+'/leave'});
  const snapshot=async()=> (await request('view')).value;
  const target=f=>Object.fromEntries(['pageId','revision','url','width','height','instanceId','geometryRevision','scrollRevision'].map(k=>[k,f[k]]));
  const initial=await snapshot();
  await rpc({method:'desktop/click',scopeKey,expected:{...target(initial),imageKey:initial.imageKey},x:60,y:40});
  let previousDialog;
  for(const accept of [false,true]) {
    const prior=await snapshot();
    const reload=request('rpc',{method:'desktop/reload',scopeKey,expected:target(prior)}).catch(error=>({error}));
    let pending;
    for(let n=0;n<15;n++) {
      await pause(60); pending=await snapshot();
      if(pending.blocked?.kind==='dialog')break;
    }
    assert.equal(pending.blocked?.type,'beforeunload');
    assert.ok(pending.blocked.id,'a dialog needs a unique decision target');
    assert.notEqual(previousDialog,pending.blocked.id);
    const answer={method:'desktop/dialog',scopeKey,expected:{...target(pending),dialogId:pending.blocked.id},accept};
    if(previousDialog)await request('rpc',{...answer,expected:{...answer.expected,dialogId:previousDialog}},400);
    await rpc(answer);previousDialog=pending.blocked.id;
    const result=await reload;
    assert(!result.error,'navigation must settle without waiting for timeout');
    assert.equal(result.value.result.navigated,accept);
    const resolved=await snapshot();assert.equal(resolved.blocked,null);
    const content=await tool('browser_evaluate',{function:'()=>document.querySelector("button").textContent'});
    assert(JSON.stringify(content).includes(accept?'Arm':'123'));
  }
  console.log('beforeunload: cancelled and confirmed; stale decision refused');
  await tool('browser_navigate',{url:url+'/dates'});
  const pick=await snapshot();
  await rpc({method:'desktop/click',scopeKey,expected:target(pick),x:150,y:120});
  await pause(100);
  const dates=await snapshot();
  const position=async()=>JSON.stringify(await tool('browser_evaluate',{function:'()=>"page/list="+[window.scrollY,document.querySelector("#dates").scrollTop].join("/")'}));
  await rpc({method:'desktop/wheel',scopeKey,expected:target(dates),x:200,y:220,dx:0,dy:120});
  await pause(140);assert.match(await position(),/page\/list=0\/120/,'manual wheel must move the list, not the page');
  const wheel={x:200,y:220,deltaX:0,deltaY:120};
  await tool('browser_take_screenshot',{scale:'css',type:'png'});
  await tool('browser_mouse_move_xy',{x:40,y:40});
  await tool('browser_take_screenshot',{scale:'css',type:'png'});
  await tool('browser_mouse_wheel',wheel);
  await pause(140);assert.match(await position(),/page\/list=0\/240/,'agent wheel must move the list, not the page');
  const inventory=await rpc({method:'tools/list',workspace,session});
  const schema=inventory.tools.find(t=>t.name==='browser_mouse_wheel').inputSchema;
  assert.equal(schema.properties.x.type,'number');assert.equal(schema.properties.y.type,'number');
  await tool('browser_take_screenshot',{scale:'css',type:'png'});
  await tool('browser_action',{step:{tool:'browser_mouse_wheel',arguments:{...wheel,deltaY:-80}}});
  await pause(140);assert.match(await position(),/page\/list=0\/160/);
  console.log('nested list: manual, agent and composed wheel; background unchanged');
  samples.sort((a,b)=>a-b);
  console.log(JSON.stringify({samples:samples.length,fullBytes:totalFull,compactBytes:totalCompact,savedPercent:Math.round((1-totalCompact/totalFull)*1000)/10,medianCompactMs:Math.round(samples[6]*10)/10,wheelToFrameMs:wheelMs,tabSwitch:true}));
} finally {
  if(child?.exitCode === null) {
    child.stdin.end();
    const result=await Promise.race([exit,pause(5000).then(()=>null)]);
    if(!result){child.kill();await exit;}
  }
  fixture.closeAllConnections(); await new Promise(resolve=>fixture.close(resolve));
  await fs.rm(root,{recursive:true,force:true});
}
