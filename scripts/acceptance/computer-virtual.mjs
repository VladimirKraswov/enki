import {createRequire} from 'node:module';import {spawn} from 'node:child_process';import {mkdtemp,mkdir,writeFile} from 'node:fs/promises';import {resolve} from 'node:path';import assert from 'node:assert/strict';import {createInterface} from 'node:readline';
if(process.platform!=='darwin')throw Error('This live acceptance requires macOS and Cua Driver with agent_display.');
const {chromium}=createRequire(import.meta.url)(process.env.ENKI_PLAYWRIGHT??process.env.HOME+'/.local/share/enki/browser-runtime/current/node_modules/playwright');
await mkdir(resolve('.local'),{recursive:true});
const profile=await mkdtemp(resolve('.local/computer-virtual-'));const session='enki-virtual-'+crypto.randomUUID();await mkdir(profile+'/computer');await writeFile(profile+'/computer/enabled','');await writeFile(profile+'/computer/policy.json',JSON.stringify({desktopControl:true}));
const child=spawn(resolve('src-tauri/target/debug/enki'),['--computer-mcp'],{env:{...process.env,ENKI_PROFILE_DIR:profile},stdio:['pipe','pipe','pipe']});let stderr='';child.stderr.on('data',x=>stderr=(stderr+x).slice(-2000));const waiters=new Map();let seq=0;let browser,started=false;
const lines=createInterface({input:child.stdout});lines.on('line',line=>{try{const r=JSON.parse(line);waiters.get(r.id)?.(r);}catch{}});
async function rpc(method,params){const id=++seq;return new Promise((resolve,reject)=>{const timer=setTimeout(()=>{waiters.delete(id);reject(Error('deadline '+method+' '+stderr));},20000);waiters.set(id,r=>{waiters.delete(id);clearTimeout(timer);r.error?reject(Error(JSON.stringify(r.error))):resolve(r.result);});child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');});}
async function call(name,args={}){const r=await rpc('tools/call',{name,arguments:{session,...args}});await writeFile('.local/computer-196-virtual-last.json',JSON.stringify(r.structuredContent??r.content.filter(c=>c.type==='text'),null,2));if(r.isError)throw Error(name+': '+JSON.stringify(r.structuredContent??r.content).slice(0,1500));if(name==='get_window_state'){const image=r.content.find(c=>c.type==='image'&&c.mimeType==='image/png');if(image)await writeFile('.local/computer-196-virtual-native.png',Buffer.from(image.data,'base64'));}return r.structuredContent??{};}
const find=(v,p)=>{if(!v||typeof v!=='object')return null;if(p(v))return v;for(const x of Object.values(v)){const r=find(x,p);if(r)return r;}return null;};
try{
 await rpc('initialize',{protocolVersion:'2024-11-05',capabilities:{},clientInfo:{name:'enki-virtual-acceptance',version:'1'}});child.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})+'\n');
 const names=(await rpc('tools/list',{})).tools.map(t=>t.name);assert(names.includes('agent_display'));
 await call('start_session');started=true;
 const original=await call('list_displays');const baselineCount=original.displays.length;assert(baselineCount>0);
 const created=await call('agent_display',{action:'create',width:1280,height:800,name:'Enki isolated acceptance'});await writeFile('.local/computer-196-virtual-created.json',JSON.stringify(created,null,2));
 const area=find(created,v=>Number.isFinite(v.x)&&Number.isFinite(v.y)&&v.width===1280&&v.height===800);assert(area,'virtual display geometry');
 const expanded=await call('list_displays');assert.equal(expanded.displays.length,baselineCount+1);
 console.log('PASS own virtual display created alongside '+baselineCount+' existing displays.');
 browser=await chromium.launch({headless:false,executablePath:process.env.ENKI_CHROMIUM??process.env.HOME+'/Library/Caches/ms-playwright/chromium-1140/chrome-mac/Chromium.app/Contents/MacOS/Chromium',args:['--window-size=900,650']});
 const page=await browser.newPage();await page.setContent('<title>Enki own virtual test</title><main><button onclick="document.getElementById(\'r\').textContent=\'Enki virtual action confirmed\'">Enki virtual test button</button><output id="r">Waiting</output></main>');
 const cdp=await browser.newBrowserCDPSession();const processes=await cdp.send('SystemInfo.getProcessInfo');const pid=processes.processInfo.find(p=>p.type==='browser').id;
 const windows=await call('list_windows',{pid});const candidates=windows.windows.filter(w=>w.pid===pid&&w.bounds.width>600&&w.bounds.height>300);assert.equal(candidates.length,1);
 const target={pid,window_id:candidates[0].window_id};
 await call('set_window_frame',{...target,x:area.x+30,y:area.y+40,width:900,height:650});
 const placed=(await call('list_windows',{pid})).windows.find(w=>w.window_id===target.window_id);assert(placed.bounds.x>=area.x&&placed.bounds.x+placed.bounds.width<=area.x+area.width);assert(placed.bounds.y>=area.y&&placed.bounds.y+placed.bounds.height<=area.y+area.height);
 const snap=await call('get_window_state',{...target,tree_format:'elements',max_elements:100,max_depth:25,query:'Enki virtual test button',max_dimension:1280});const button=find(snap,v=>v.element_token&&v.label==='Enki virtual test button');assert(button,'fresh AX button on virtual display');
 await call('click',{...target,element_token:button.element_token,delivery_mode:'background'});await page.getByText('Enki virtual action confirmed',{exact:true}).waitFor({timeout:5000});
 await call('get_window_state',{...target,tree_format:'elements',max_elements:100,max_depth:25,query:'Enki virtual action confirmed',max_dimension:1280});
 console.log('PASS real Mac: moved only own test window to virtual display, verified global geometry, fresh AX click changed DOM independently; final native screenshot saved. No physical-pointer independence claim.');
 await browser.close();browser=null;
 await call('end_session');started=false;
 const restored=await call('list_displays');assert.equal(restored.displays.length,baselineCount);
 console.log('PASS session cleanup removed only its virtual display; original '+baselineCount+' displays remain.');
}finally{await browser?.close();if(started)await call('end_session').catch(e=>console.error('Session cleanup failed:',e.message));child.stdin.end();await new Promise(r=>{const t=setTimeout(()=>{child.kill();r();},3000);child.on('exit',()=>{clearTimeout(t);r();});});lines.close();}
