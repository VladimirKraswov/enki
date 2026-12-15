import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,mkdir,realpath,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {decode,encode,matteReport} from '../motion-png.mjs';
import {cycleDistance,legPlan} from '../motion-layers.mjs';
import {audit,pose,rig,motions,render} from '../sprite-motion.mjs';
import {tensor,resolvePose,applyJoints,restore,cleanMatte} from '../pose.mjs';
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
test('edge spill is removed only where connected to transparent background',()=>{
 const src=fixture();const magenta=[166,57,200];
 for(let i=0;i<src.data.length;i+=4)if(!src.data[i+3])src.data.set(magenta,i);
 const edge=(64*22+12)*4,inner=(64*22+24)*4;
 src.data.set(magenta,edge);src.data.set(magenta,inner);
 const clean=cleanMatte(src);assert.equal(clean.removed,1);
 assert.equal(clean.image.data[edge+3],0);assert.equal(clean.image.data[inner+3],255);assert.equal(src.data[edge+3],255);
});

test('pose inference is scoped, weak landmarks require confirmation, only bounded gaps are restored',()=>{
 const src=fixture(),box=tensor(src);assert.equal(box.rgb.length,192*192*4);
 const output={model:'movenet-lightning',points:Array.from({length:17},()=>[.5,.5,.05])};
 const weak=resolvePose(src,box,output);assert.equal(weak.usable,false);assert.equal(weak.points[11].source,'outline');
 assert.throws(()=>applyJoints(src,weak,{}));assert.throws(()=>restore(src,weak));
 assert.throws(()=>resolvePose(src,box,output,{leftAnkle:[99,99]}));
 const manual=Object.fromEntries(weak.points.slice(5).map((p,i)=>[p.name,[i%2?20:44,[32,40,48,56,70,85][Math.floor(i/2)]]]));
 const pose=resolvePose(src,box,output,manual);assert.equal(pose.usable,true);
 const calibrated=applyJoints(src,pose,{});assert.equal(calibrated.hip,.6);assert.equal(calibrated.limbs.length,2);
 const hole=(63*64+20)*4;src.data.fill(0,hole,hole+4);
 const result=restore(src,pose);assert.equal(result.restored,1);assert.equal(src.data[hole+3],0);assert.equal(result.image.data[hole+3],255);
 assert.deepEqual(result.image.data.subarray(0,hole),src.data.subarray(0,hole));
 assert.deepEqual(result.image.data.subarray(hole+4),src.data.subarray(hole+4));
});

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
test('profile contact offsets cancel world travel; only running has a flight phase',()=>{
 const src=fixture(),r=rig(src,{motions,view:'side'}),size=128;
 const H=Math.min(.79*size,.56*size*r.h/r.w);
 for(const m of ['walk','run']){
  const dx=cycleDistance(r,size,m);
  const samples=Array.from({length:8},(_,i)=>pose(m,i/8,1));
  assert.equal(samples.some(p=>p.limbs.every(l=>!l.contact)),m==='run');
  const world=samples.slice(0,3).map((p,i)=>i*dx/8+legPlan(r,0,H,H*r.w/r.h,117,80,p.limbs[0],m,i/8).advance);
  assert.ok(Math.max(...world)-Math.min(...world)<.01);
  const {sheet}=render(src,r,m,size,8);const feet=audit(sheet,8).feet;
  assert.equal(feet.some(y=>y<116),m==='run');
 }
 assert.equal(cycleDistance(r,128,'idle'),undefined);
 assert.throws(()=>rig(src,{motions,armWidth:.5}));
 assert.throws(()=>rig(src,{motions,near:'invalid'}));
});

test('near layer changes the visible pixels at crossings but not the head',()=>{
 const src=fixture();const images=['left','right'].map(near=>render(src,rig(src,{motions,view:'side',near}),'run',96,8).sheet);
 const [a,b]=images.map(s=>s.data);assert.notDeepEqual(a,b);
 assert.deepEqual(a.subarray(0,96*8*4*30),b.subarray(0,96*8*4*30));
});

test('jump, fall, landing and rest meet on the same pixel pose',()=>{
 const image=fixture(),r=rig(image,{motions,view:'side'});
 function frame(m,index){
  const {sheet}=render(image,r,m,96,8);
  return Buffer.concat(Array.from({length:96},(_,y)=>{
    const start=(y*sheet.width+index*96)*4;return sheet.data.subarray(start,start+96*4);
  }));
 }
 for(const [a,b] of [['jump','fall'],['fall','land'],['land','idle']])assert.equal(sha256(frame(a,7)),sha256(frame(b,0)),`${a} → ${b}`);
 assert.equal(sha256(frame('idle',0)),sha256(frame('jump',0)));
});

test('a stylised head keeps its height through anticipation, lift and landing',()=>{
 const image=fixture();
 for(let y=8;y<36;y++)for(let x=12;x<52;x++)image.data[(64*y+x)*4+2]=220;
 for(const m of ['idle','jump','fall','land']){
  const {sheet}=render(image,rig(image,{motions}),m,96,8);
  const heights=Array.from({length:8},(_,i)=>{
   const ys=new Set();for(let y=0;y<96;y++)for(let x=0;x<96;x++)if(sheet.data[(sheet.width*y+96*i+x)*4+2]>190)ys.add(y);
   return ys.size;
  });
  assert.ok(Math.min(...heights)>20&&Math.max(...heights)-Math.min(...heights)<=1,`${m} ${heights}`);
 }
});
test('touching legs require explicit split and hip, no silent guessed division',()=>{
 const image=fixture();for(let y=60;y<88;y++)image.data.fill(255,(64*y+28)*4,(64*y+37)*4);
 assert.throws(()=>rig(image,{motions}),/ноги/);
 const r=rig(image,{motions,hip:.64,split:.5,view:'side'});
 assert.equal(r.occluded,true);
 const {sheet}=render(image,r,'run',96,8);
 const a=audit(sheet,8);assert.ok(a.changes.every(n=>n>0));assert.equal(Math.max(...a.feet),87);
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
 let detections=0;
 const poseRun=createImages({configFile,cwd:directory,stateTransaction:async(_,f)=>f(state),fetcher:async(url,o)=>{
   detections++;assert.ok(url.endsWith('/pose'));assert.equal(JSON.parse(o.body).rgb.length,192*192*4);
   return new Response(JSON.stringify({model:'movenet-lightning',points:Array.from({length:17},()=>[.5,.5,.1])}));
 }});
 const pose=await execute(`return await $.image.pose({source:'attachment:1'})`,poseRun,ctx);assert.equal(pose.ok,true,pose.error);assert.equal(pose.value.images[0].pose.points.length,17);
 const refused=await execute(`return await $.image.animate({source:'attachment:1',pose:true})`,poseRun,ctx);assert.equal(refused.ok,false);assert.equal(detections,1);
 const first=await go(96);assert.equal(first.ok,true,first.error);assert.equal(first.value.images.length,6);assert.equal(reviewed.length,1);
 assert.equal(first.value.vision,undefined);assert.equal(state.latest,undefined);assert.deepEqual(state.requests,{});
 for(const img of first.value.images){const bytes=await readFile(new URL(img.url));assert.equal(decode(bytes).width,768);assert.equal(img.clip.frames,8);}
 await stage(false);assert.deepEqual((await go(96)).value,first.value);assert.equal(reviewed.length,1);
 assert.equal((await go(64)).ok,true);assert.match((await go(80)).error,/два комплекта/);
 assert.equal((await go(96,{...ctx,sessionID:'other'})).ok,false);
 assert.equal((await execute(`return await $.image.animate({source:'/tmp/a.png'})`,run,ctx)).ok,false);
 }finally{await rm(directory,{recursive:true,force:true});}
});
