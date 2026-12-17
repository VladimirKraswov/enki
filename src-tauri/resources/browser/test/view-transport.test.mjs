import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createView, projectFrame, pointerPixelProof, matchesBitmap } from '../view.mjs';
import { EventEmitter } from 'node:events';

function fixture() {
  const context = new EventEmitter(), pages = [];
  context.pages = () => pages;
  const page = (url) => {
    const p = new EventEmitter(); let bytes = Buffer.from('frame');
    Object.assign(p, { isClosed: () => false, viewportSize: () => ({width:320,height:240}), url: () => url,
      screenshot: async () => bytes, title: async () => url, context: () => context,
      setBytes: value => { bytes = Buffer.from(value); } });
    pages.push(p); return p;
  };
  return { context, page, view: createView(async () => context) };
}

test('omits only identical pixel bytes; keeps metadata, sends pixels after change or tab switch', async () => {
  const {context,page,view} = fixture();
  const a = page('https://a.test/'); const first = await view.frame(context);
  assert.match(first.imageKey,/^[a-f0-9]{32}$/);
  const next = await view.frame(context);
  assert.equal(next.imageKey,first.imageKey);
  const short = projectFrame({...next,busy:true},first.imageKey);
  assert.equal(short.busy,true); assert.equal(short.image,undefined); assert.equal(short.imageUnchanged,true);
  assert.equal(projectFrame(next,'wrong').image,next.image);
  a.setBytes('different');
  const changed = await view.frame(context);
  assert.notEqual(changed.imageKey,first.imageKey);
  assert.equal(projectFrame(changed,first.imageKey).image,changed.image);
  const b = page('https://b.test/'); b.setBytes('different');
  const other = await view.frame(context,'2');
  assert.notEqual(other.pageId,changed.pageId);
  assert.notEqual(other.imageKey,changed.imageKey);
  assert.equal(projectFrame(other,changed.imageKey).image,other.image);
  assert.equal(projectFrame({browserOpen:false},first.imageKey).imageUnchanged,undefined);
});

test('a changed paint on the same page cannot retarget a click or a drag', async () => {
  const {context,page,view} = fixture();
  const a = page('https://fields.test/');
  const calls = [];
  a.mouse = {click: async (...point) => calls.push(point)};
  await view.resize(320,240);
  const seen = await view.frame(context);
  a.setBytes('fields reflowed');
  await assert.rejects(view.manual('desktop/click',{x:100,y:120, expected:seen}),/изменилось/);
  await assert.rejects(view.manual('desktop/drag',{x:100,y:120,endX:101,endY:121,expected:seen}),/изменилось/);
  assert.deepEqual(calls,[]);
  const fresh=await view.frame(context);
  await view.manual('desktop/click',{x:100,y:120,expected:fresh});
  assert.deepEqual(calls,[[100,120]]);
});

test('changes away from a focused checkbox do not block it; a changed target still does', async () => {
  const { default: jpeg } = await import('jpeg-js');
  const { context, page, view } = fixture();
  const a = page('https://fields.test/');
  const calls = [];
  a.mouse = {click: async (...point) => calls.push(point)};
  await view.resize(320,240);
  const image = (x, y) => {
    const data = Buffer.alloc(320 * 240 * 4, 255);
    if (x !== undefined) for (let j=y; j<y+12; j++) for (let i=x; i<x+12; i++)
      data.fill(0, (j*320+i)*4, (j*320+i)*4+3);
    return jpeg.encode({data,width:320,height:240},65).data;
  };
  a.setBytes(image());
  const seen = await view.frame(context);
  a.setBytes(image(32,32)); // caret far from the checkbox
  const elsewhere = await view.frame(context);
  await view.manual('desktop/click',{x:180,y:120,expected:seen});
  a.setBytes(image(176,116)); // now the actual target changed
  await assert.rejects(view.manual('desktop/click',{x:180,y:120,expected:elsewhere}),/под указателем изменилось/);
  assert.deepEqual(calls,[[180,120]]);
});

test('proof reuses only exact image and rectangle, never the previous decision', async () => {
  let count=0;
  const proof=pointerPixelProof(async()=>({decode(bytes) {
    count++; const data=Buffer.alloc(80*80*3); data[(40*80+40)*3]=bytes[0];
    return {width:80,height:80,data};
  }}));
  const img=n=>Buffer.from([n]).toString('base64');
  const compare=(a,b,x)=>proof(img(a),img(b),{width:80,height:80},{x,y:x},'desktop/click');
  assert.equal(await compare(1,2,10),true); assert.equal(count,2);
  assert.equal(await compare(2,3,10),true); assert.equal(count,3);
  assert.equal(await compare(2,3,40),false); assert.equal(count,5);
  assert.equal(await compare(2,3,40),false); assert.equal(count,5);
  assert.equal(await proof(img(2),img(3),{width:81,height:80},{x:40,y:40},'desktop/click'),false);
});

test('a connected cast without paints does not freeze the fallback screenshot', async () => {
  const {context,page,view}=fixture(); const p=page('https://dialog.test/');
  context.newCDPSession=async()=>Object.assign(new EventEmitter(),{send:async()=>{},detach:async()=>{}});
  await view.resize(320,240); await view.page();
  const first=await view.frame(context); p.setBytes('modal opened');
  const modal=await view.frame(context); assert.notEqual(modal.imageKey,first.imageKey);
  let clicks=0; p.mouse={click:async()=>{clicks++; p.setBytes('modal closed');}};
  await view.manual('desktop/click',{x:100,y:20,expected:modal});
  const after=await view.frame(context); assert.notEqual(after.imageKey,modal.imageKey); assert.equal(clicks,1);
  p.emit('close');
});

test('a cropped compositor frame never replaces full CSS pixels; cancelled drags release once', async () => {
  const {context,page,view}=fixture(), p=page('https://canvas.test/');
  const events=[];
  const cdp=Object.assign(new EventEmitter(),{send:async(method,args)=>events.push([method,args]),detach:async()=>{}});
  context.newCDPSession=async()=>cdp;
  await view.resize(320,240);await view.page();await view.frame(context);
  assert.deepEqual(events.find(([name])=>name==='Emulation.setVisibleSize')?.[1],{width:320,height:240});
  cdp.emit('Page.screencastFrame',{metadata:{deviceWidth:320,deviceHeight:153},data:Buffer.from('crop').toString('base64'),sessionId:7});
  const {default:jpeg} = await import('jpeg-js');
  const crop = jpeg.encode({width:320,height:153,data:Buffer.alloc(320*153*4)},65).data.toString('base64');
  assert.equal(matchesBitmap(crop,320,153),true);
  assert.equal(matchesBitmap(crop,320,240),false);
  assert.equal(matchesBitmap(crop.slice(0,32),320,153),false);
  cdp.emit('Page.screencastFrame',{metadata:{deviceWidth:320,deviceHeight:240},data:crop,sessionId:8});
  p.setBytes('full');
  const expected=await view.frame(context);
  assert.equal(Buffer.from(expected.image,'base64').toString(),'full');
  assert(events.some(([name,args])=>name==='Page.screencastFrameAck' && args.sessionId===7));
  const calls=[];
  p.mouse={down:async({button})=>calls.push('down '+button),move:async x=>calls.push(x),up:async({button})=>calls.push('up '+button)};
  const drag=phase=>view.manual('desktop/drag',{phase,gesture:9,button:'middle',expected,x:50,y:30,endX:90,endY:50});
  await drag('start');await drag('cancel');await view.releaseDrag();
  await assert.rejects(drag('move'),/завершено/);
  assert.deepEqual(calls,[50,'down middle',90,'up middle']);
  p.emit('close');
});

test('only a first-party main frame 429 is reported, without its URL or data', async t => {
  t.mock.timers.enable({apis:['Date'],now:10000});
  const {context,page,view}=fixture(), p=page('https://login.test/');
  const main={};p.mainFrame=()=>main;
  await view.frame(context);
  const response=(origin,frame,status=429)=>p.emit('response',{status:()=>status,url:()=>origin+'/private-request',
    request:()=>({frame:()=>frame,resourceType:()=>'fetch'})});
  response('https://third.test',main);response('https://login.test',{});response('https://login.test',main,200);
  assert.equal((await view.frame(context)).rateLimited,undefined);
  response('https://login.test',main);
  const limited=await view.frame(context);
  assert.equal(limited.rateLimited,true);assert(!JSON.stringify(limited).includes('private-request'));
  t.mock.timers.tick(31000);assert.equal((await view.frame(context)).rateLimited,undefined);
  response('https://login.test',main);p.emit('framenavigated',main);
  assert.equal((await view.frame(context)).rateLimited,undefined);p.emit('close');
});

test('a silent cast cannot freeze a completed form or trigger another submit', async t => {
  t.mock.timers.enable({apis:['Date'],now:10000});
  const {context,page,view}=fixture(), p=page('https://login.test/');
  const cdp=Object.assign(new EventEmitter(),{send:async()=>{},detach:async()=>{}});
  context.newCDPSession=async()=>cdp;
  await view.resize(320,240);await view.page();await view.frame(context);
  let submits=0, captures=0;
  p.keyboard={press:async()=>{submits++}};
  await view.manual('desktop/key',{key:'Enter'});
  const paint=s=>cdp.emit('Page.screencastFrame',{data:Buffer.from(s).toString('base64'),sessionId:1});
  paint('spinner');
  const spinner=await view.frame(context);
  p.screenshot=async()=>{captures++;return Buffer.from('finished')};
  t.mock.timers.tick(3000);
  const done=await view.frame(context);
  assert.equal(Buffer.from(done.image,'base64').toString(),'finished');
  assert.notEqual(done.imageKey,spinner.imageKey);
  assert.equal((await view.frame(context)).imageKey,done.imageKey);
  assert.equal(captures,1);
  t.mock.timers.tick(3000);
  p.screenshot=async()=>{throw Error('no response')};
  assert.equal((await view.frame(context)).stale,true);
  paint('stream resumed');
  assert.equal(Buffer.from((await view.frame(context)).image,'base64').toString(),'stream resumed');
  assert.equal(submits,1);p.emit('close');
});

test('a stopped cast cannot keep pre-keyboard pixels after a confirmed Enter', async () => {
  const {context,page,view}=fixture();const p=page('https://keyboard.test/');
  const cdp=Object.assign(new EventEmitter(),{send:async()=>{},detach:async()=>{}});
  context.newCDPSession=async()=>cdp;
  await view.resize(320,240);await view.page();await view.frame(context);
  cdp.emit('Page.screencastFrame',{data:Buffer.from('form').toString('base64'),sessionId:1});
  const seen=await view.frame(context);assert.equal(Buffer.from(seen.image,'base64').toString(),'form');
  p.keyboard={press:async key=>{assert.equal(key,'Enter');p.setBytes('submitted');}};
  await view.manual('desktop/key',{key:'Enter',expected:seen});
  assert.equal(Buffer.from((await view.frame(context)).image,'base64').toString(),'submitted');
  p.emit('close');
});

test('polling one tab does not keep the other tab encoding', async () => {
  const {context,page} = fixture(); const a=page('https://a.test/'); const b=page('https://b.test/');
  const stopped=[];
  context.newCDPSession=async value=>Object.assign(new EventEmitter(),{send:async method=>{if(method==='Page.stopScreencast')stopped.push(value);},detach:async()=>{}});
  const view=createView(async()=>context,{castIdleMs:40});
  await view.frame(context,'1'); await view.frame(context,'2');
  for(let i=0;i<7;i++) {await new Promise(resolve=>setTimeout(resolve,12));await view.frame(context,'2');}
  assert.deepEqual(stopped,[a]); b.emit('close');
});
