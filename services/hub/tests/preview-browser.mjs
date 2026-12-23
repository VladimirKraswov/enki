// Isolated browser acceptance: only synthetic pages, real Hub HTTP handler and policy headers.
import {createRequire} from 'node:module';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import https from 'node:https';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
const {chromium}=createRequire(import.meta.url)(process.env.ENKI_PLAYWRIGHT||'playwright');
const server=spawn('python3',['-u','-c',`import test_http
s=test_http.HTTP();s.setUp();print(str(s.server.server_port)+' '+s.tmp.name,flush=True)
try:input()
finally:s.tearDown()`],{cwd:fileURLToPath(new URL('.',import.meta.url)),stdio:['pipe','pipe','inherit']});
let browser;
try{
 const [line]=await once(server.stdout,'data');const [port,folder]=line.toString().trim().split(' '),origin='https://localhost:'+Number(port);
 const ca=readFileSync(folder+'/cert');
 function request(url,body,originHeader){return new Promise((resolve,reject)=>{
   const req=https.request(url,{ca,family:4,method:body?'POST':'GET',headers:body?{'Content-Type':'application/json','Content-Length':Buffer.byteLength(body)}:originHeader?{Origin:originHeader}:{}},res=>{const parts=[];res.on('data',b=>parts.push(b));res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,body:Buffer.concat(parts)}));});req.on('error',reject);req.end(body);
 });}
 async function api(body){const r=await request(origin+'/api/remote/preview',JSON.stringify({session:'test',...body}));assert.equal(r.status,200);return JSON.parse(r.body);}
 async function publish(v){
  const files={};for(const [file,source] of Object.entries({'index.html':'<meta name="viewport" content="width=device-width"><link rel="stylesheet" href="style.css"><h1>Fixture</h1><script type="module" src="main.js"></script>', 'style.css':'h1{color:rgb(10,20,30)}','main.js':`let safe=false;try{parent.document.body.innerHTML='unsafe'}catch{safe=true} const j=await (await fetch('./data.json')).json();document.querySelector('h1').textContent=safe?j.name:'leak';`, 'data.json':JSON.stringify({name:v?'second':'first'})})){
    const hash=createHash('sha256').update(source).digest('hex');await api({action:'chunk',hash,data:Buffer.from(source).toString('base64')});files[file]=[hash];
  }return api({action:v?'update':'create',id:v?.id,revision:v?.rev,entry:'index.html',title:'Demo',files});
 }
 const v=await publish();browser=await chromium.launch({executablePath:process.env.ENKI_CHROMIUM});const page=await browser.newPage({viewport:{width:320,height:550}});await page.route('**/*',async r=>{const url=r.request().url();if(new URL(url).origin!==origin)return r.abort();return r.fulfill(await request(url,null,r.request().headers().origin));});page.on('pageerror',e=>console.error(e.message));page.on('console',m=>{if(m.type()==='error')console.error(m.text().slice(0,220));});
 await page.goto(origin+'/preview/'+v.id+'/latest/');const frame=page.frameLocator('iframe');await frame.getByText('first',{exact:true}).waitFor({timeout:8000});assert.equal(await frame.locator('h1').evaluate(n=>getComputedStyle(n).color),'rgb(10, 20, 30)');
 await publish(v);await frame.getByText('second',{exact:true}).waitFor({timeout:10000});await api({action:'remove',id:v.id,revision:2});await page.getByText('Предпросмотр удалён или устарел.').waitFor({timeout:10000});console.log('Preview OK: opaque sandbox, CSS, modules, fetch, refresh, removal');
}finally{await browser?.close();server.stdin.end('\n');}
