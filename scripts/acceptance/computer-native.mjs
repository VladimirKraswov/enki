import {spawn} from 'node:child_process';import {mkdtemp,mkdir,writeFile,unlink} from 'node:fs/promises';import {resolve} from 'node:path';import assert from 'node:assert/strict';import {createInterface} from 'node:readline';
if(process.platform!=='darwin')throw Error('This acceptance checks the real macOS CoreGraphics inventory; run on macOS.');
await mkdir(resolve('.local'),{recursive:true});
const profile=await mkdtemp(resolve('.local/computer-readonly-'));const session='enki-readonly-'+crypto.randomUUID();
await mkdir(profile+'/computer');await writeFile(profile+'/computer/enabled','');await writeFile(profile+'/computer/policy.json',JSON.stringify({desktopControl:true}));
const child=spawn(resolve('src-tauri/target/debug/enki'),['--computer-mcp'],{env:{...process.env,ENKI_PROFILE_DIR:profile},stdio:['pipe','pipe','pipe']});let stderr='';child.stderr.on('data',x=>stderr=(stderr+x).slice(-1000));const waiters=new Map();let seq=0;
const lines=createInterface({input:child.stdout});lines.on('line',line=>{try{const r=JSON.parse(line);waiters.get(r.id)?.(r);}catch{}});
async function rpc(method,params){const id=++seq;return new Promise((resolve,reject)=>{const timer=setTimeout(()=>{waiters.delete(id);reject(Error('deadline '+method+stderr));},15000);waiters.set(id,r=>{waiters.delete(id);clearTimeout(timer);r.error?reject(Error(JSON.stringify(r.error))):resolve(r.result);});child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');});}
try{
 await rpc('initialize',{protocolVersion:'2024-11-05',capabilities:{},clientInfo:{name:'enki-readonly-acceptance',version:'1'}});child.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})+'\n');
 const tools=(await rpc('tools/list',{})).tools.map(t=>t.name);for(const name of ['list_displays','get_desktop_state','set_window_frame','bring_to_front'])assert(tools.includes(name));assert(!tools.includes('kill_app'));
 const displays=await rpc('tools/call',{name:'list_displays',arguments:{session}});assert(!displays.isError);const d=displays.structuredContent.displays;assert(d.length>0);assert(d.every(v=>typeof v.built_in==='boolean'&&typeof v.primary==='boolean'));
 console.log('PASS native MCP inventory: '+d.length+' active; '+d.filter(v=>v.built_in).length+' built-in; '+d.filter(v=>!v.built_in).length+' external.');
 await writeFile(profile+'/computer/policy.json',JSON.stringify({desktopControl:false}));
 const blocked=await rpc('tools/call',{name:'get_desktop_state',arguments:{session}});assert.equal(blocked.isError,true);
 const narrow=(await rpc('tools/list',{})).tools.map(t=>t.name);assert(!narrow.includes('get_desktop_state'));assert(!narrow.includes('bring_to_front'));assert(narrow.includes('list_displays'));
 await unlink(profile+'/computer/enabled');const stopped=await rpc('tools/call',{name:'list_displays',arguments:{session}});assert.equal(stopped.isError,true);
 console.log('PASS native live policy downgrade and emergency gate: stale privileged call blocked before driver; no screenshots/input/owner-data modifications.');
}finally{child.stdin.end();await new Promise(r=>{const t=setTimeout(()=>{child.kill();r();},3000);child.on('exit',()=>{clearTimeout(t);r();});});lines.close();}
