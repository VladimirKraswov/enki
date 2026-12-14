import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,mkdir,realpath,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {decode,encode,matteReport} from '../motion-png.mjs';
import {audit,pose,rig,motions,render} from '../sprite-motion.mjs';
import {animation} from '../animation.mjs';
import {execute} from '../codemode-core.mjs';
import {sha256} from '../image-generation-png.mjs';
import {createImages} from '../image-generation-core.mjs';

// Abstract two-column alpha fixture, no owner files or model requests.
function fixture(){
 const data=Buffer.alloc(64*96*4);
 for(let y=8;y<88;y++)for(let x=12;x<52;x++)if(y<60||x<28||x>36)data.set([x*4,y*2,80,255],(64*y+x)*4);
 return {width:64,height:96,data};
}
test('a real matte is different from an opaque or empty alpha channel',()=>{
 const src=fixture();assert.equal(matteReport(encode(src)).warning,null);
 src.data.fill(255);assert.match(matteReport(encode(src)).warning,/фона/);
 src.data.fill(0);assert.match(matteReport(encode(src)).warning,/объекта/);
});
test('RGBA roundtrip and corruption rejection',()=>{
 const src=fixture(),b=encode(src);assert.deepEqual(decode(b),src);
 b[50]^=1;assert.throws(()=>decode(b));assert.throws(()=>decode(b.subarray(0,-8)));
});
test('reports actual duplicate/edge pixels and rejects empty frames or missing legs',()=>{
 const src=fixture();src.data.fill(255);
 assert.throws(()=>rig(src,{motions}),/прозрачном/);
 const r=audit(src,4);assert.equal(r.warnings.length,2);
 src.data.fill(0);assert.throws(()=>audit(src,4),/пустой/);
 const joined=fixture();for(let y=60;y<88;y++)joined.data.fill(255,(64*y+28)*4,(64*y+37)*4);
 assert.throws(()=>rig(joined,{motions}),/ноги/);
});
test('sheet audit catches repeated half cycles without touching files',async()=>{
 const image=fixture();
 const {sheet}=render(image,rig(image,{motions,view:'side'}),'run',96,8);
 for(let y=0;y<96;y++)sheet.data.copy(sheet.data,(y*768+384)*4,y*768*4,(y*768+384)*4);
 const {audit:report}=await animation('audit_sheet',{frames:8},null,{bytes:encode(sheet)});
 assert.deepEqual(report.opposite,[100,100,100,100]);assert.match(report.warnings.join(),/смену опоры/);
});

test('foot contact moves backwards, alternates and opposes hand swing',()=>{
 for(const motion of ['walk','run']){
 const phases=Array.from({length:8},(_,i)=>pose(motion,i/8,96).limbs);
 assert.ok(phases[0][0].foot>phases[1][0].foot && phases[1][0].foot>phases[2][0].foot);
 for(let i=0;i<4;i++)assert.deepEqual(phases[i][0],phases[i+4][1]);
 assert.ok(phases[0][0].foot*phases[0][0].hand<0);assert.ok(phases.some(p=>p[0].lift>6));
 }
});
test('all six clips have distinct poses, common ground and no clipping',()=>{
 const src=fixture(),joints=rig(src,{motions});
 for(const m of motions){const {sheet,loop,ground}=render(src,joints,m,96,8),report=audit(sheet,8,loop);
 assert.equal(sheet.width,768);assert.ok(report.feet.every(y=>y<=ground));
 assert.ok(report.changes.every(v=>v>0),m);assert.ok(!report.warnings.some(w=>w.includes('края')));
 }
});
test('sandbox to session-scoped PNG: no GPU calls, idempotence, bounded corrections',async()=>{
 const directory=await realpath(await mkdtemp(join(tmpdir(),'enki-motion-')));
 try{
 const ctx={engine:'pi',sessionID:'test'},root=join(directory,'image-context'),configFile=join(directory,'config.json');
 const id=sha256(JSON.stringify([directory,'pi','test']));await mkdir(root);
 const input=encode(fixture());
 await writeFile(configFile,JSON.stringify({enabled:true,endpoint:'http://127.0.0.1/api/images'}));
 const stage=async vision=>writeFile(join(root,id+'.json'),JSON.stringify({version:1,directory,...ctx,messageID:'turn',supportsVision:vision,images:[{mime:'image/png',data:input.toString('base64'),sha256:sha256(input)}]}));
 await stage(true);const state={requests:{},jobs:[]};
 const run=createImages({configFile,cwd:directory,stateTransaction:async(_,f)=>f(state),fetcher:()=>assert.fail('no HTTP')});
 const reviewed=[];
 const go=(size,identity=ctx)=>execute(`return await $.image.animate({source:'attachment:1',size:${size}})`,run,identity,undefined,{onVision:images=>reviewed.push(...images)});
 const first=await go(96);assert.equal(first.ok,true,first.error);assert.equal(first.value.images.length,6);assert.equal(reviewed.length,1);
 assert.equal(first.value.vision,undefined);assert.equal(state.latest,undefined);assert.deepEqual(state.requests,{});
 for(const img of first.value.images){const bytes=await readFile(new URL(img.url));assert.equal(decode(bytes).width,768);assert.equal(img.clip.frames,8);}
 await stage(false);assert.deepEqual((await go(96)).value,first.value);assert.equal(reviewed.length,1);
 assert.equal((await go(64)).ok,true);assert.match((await go(80)).error,/два комплекта/);
 assert.equal((await go(96,{...ctx,sessionID:'other'})).ok,false);
 assert.equal((await execute(`return await $.image.animate({source:'/tmp/a.png'})`,run,ctx)).ok,false);
 }finally{await rm(directory,{recursive:true,force:true});}
});
