// Exercise the real Chromium surface with a deliberately silent CDP stream.
import { chromium } from 'playwright';
import { environmentOptions } from '../preferences.mjs';
import { createView } from '../view.mjs';
import assert from 'node:assert/strict';
import jpeg from 'jpeg-js';
import { setTimeout as wait } from 'node:timers/promises';
const {deviceScaleFactor,...opts}=environmentOptions({});
const browser=await chromium.launch(opts);
try {
  const context=await browser.newContext({deviceScaleFactor});
  const page=await context.newPage();
  let posts=0;
  await page.route('https://form.test/**', route=>{
    if(route.request().method()==='POST') {posts++;return route.fulfill({status:429,body:'limited'});}
    return route.fulfill({contentType:'text/html',body:`<body style="background:red"><button>Send</button><script>
    document.querySelector('button').onclick=async()=>{await fetch('/submit',{method:'POST'});document.body.style.background='green'};</script></body>`});
  });
  await page.goto('https://form.test/');
  const original=context.newCDPSession.bind(context);let cdp;
  context.newCDPSession=async target=>(cdp=await original(target));
  const view=createView(async()=>context);await view.page();await view.resize(586,681);
  await view.frame(context);await wait(250);
  await cdp.send('Page.stopScreencast');
  const pixel=f=>jpeg.decode(Buffer.from(f.image,'base64')).data.slice(-4);
  const before=await view.frame(context);assert(pixel(before)[0]>220);
  await page.locator('button').click();await page.waitForFunction(()=>document.body.style.background==='green');
  await wait(2150);
  const after=await view.frame(context);
  assert.equal(after.rateLimited,true);assert.notEqual(before.imageKey,after.imageKey);
  assert(pixel(after)[0]<20 && pixel(after)[1]>100);assert.equal(posts,1);
  console.log('Recovered changed pixels without navigation; HTTP 429 visible; one POST.');
} finally {await browser.close();}
