import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createView, projectFrame } from '../view.mjs';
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

test('polling one tab does not keep the other tab encoding', async () => {
  const {context,page} = fixture(); const a=page('https://a.test/'); const b=page('https://b.test/');
  const stopped=[];
  context.newCDPSession=async value=>Object.assign(new EventEmitter(),{send:async method=>{if(method==='Page.stopScreencast')stopped.push(value);},detach:async()=>{}});
  const view=createView(async()=>context,{castIdleMs:40});
  await view.frame(context,'1'); await view.frame(context,'2');
  for(let i=0;i<7;i++) {await new Promise(resolve=>setTimeout(resolve,12));await view.frame(context,'2');}
  assert.deepEqual(stopped,[a]); b.emit('close');
});
