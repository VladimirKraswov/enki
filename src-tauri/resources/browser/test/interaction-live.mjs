// Isolated real Chromium. Run with PLAYWRIGHT_BROWSERS_PATH pointing at the browser cache.
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import { chromium } from 'playwright';
import jpeg from 'jpeg-js';
import { createView } from '../view.mjs';
import { environmentOptions } from '../preferences.mjs';

const {deviceScaleFactor,...launch} = environmentOptions({display:'embedded',engine:'chromium',reduceAutomationSignals:true});
const browser = await chromium.launch(launch);
try {
  const context = await browser.newContext({deviceScaleFactor});
  const page = await context.newPage();
  const view = createView(async () => context);
  await view.page();
  await page.setContent(`<!doctype html><style>body{margin:0} input{width:165px;height:40px} canvas{display:block;margin-top:48px}
    #edge{position:fixed;bottom:0;left:0;height:12px;width:100%;background:red}</style>
    <input id="first" placeholder="Имя"><input id="second" placeholder="Город"><canvas width="600" height="400"></canvas><div id="edge"></div>
    <script>
      const canvas=document.querySelector('canvas'),gl=canvas.getContext('webgl2');
      window.renderer=gl?.getParameter(gl.getExtension('WEBGL_debug_renderer_info').UNMASKED_RENDERER_WEBGL);
      window.angle=0;window.held=false;let last;
      canvas.onpointerdown=e=>{last=e.clientX;window.held=true;canvas.setPointerCapture(e.pointerId)};
      canvas.onpointermove=e=>{if(e.buttons && held){angle+=e.clientX-last;last=e.clientX}};
      canvas.onpointerup=()=>window.held=false;
      function paint(t){if(gl){gl.clearColor((t%1000)/1000,.1,.2,1);gl.clear(gl.COLOR_BUFFER_BIT)}
        canvas.style.transform='perspective(900px) rotateY('+angle/10+'deg)';requestAnimationFrame(paint)}paint(0);
    </script>`);
  const renderer=await page.evaluate(()=>window.renderer);
  assert(renderer,'WebGL2 unavailable');
  for(const [width,height] of [[640,900],[1200,520],[853,613]]) {
    await view.resize(width,height);
    for(let i=0;i<4;i++) {
      const frame=await view.frame(context);
      const img=jpeg.decode(Buffer.from(frame.image,'base64'));
      assert.deepEqual([img.width,img.height],[width,height]);
      assert(img.data.at(-100)>200 && img.data.at(-99)<60,`missing bottom stripe ${width}x${height} sample ${i} ${img.data.slice(-100,-96)} ${await page.evaluate(()=>[innerWidth,innerHeight,document.querySelector('#edge').getBoundingClientRect().y])}`);
      await wait(60);
    }
  }
  const focus=()=>page.evaluate(()=>document.activeElement.id);
  const stale=await view.frame(context);
  await page.evaluate(()=>document.querySelector('input').style.marginLeft='200px');
  await wait(180);
  await assert.rejects(view.manual('desktop/click',{expected:stale,x:16,y:18}),/изменилось/);
  assert.equal(await focus(),'');
  for(let i=0;i<4;i++) {
    const expected=await view.frame(context);await wait(65);
    await view.manual('desktop/click',{expected,x:280,y:20});
    assert.equal(await focus(),'first');
    await view.manual('desktop/key',{key:'Tab',expected});
    assert.equal(await focus(),'second');await wait(90);
  }
  const expected=await view.frame(context);
  await wait(65);
  const drag=(phase,endX,gesture=7)=>view.manual('desktop/drag',{phase,gesture,button:'left',expected,x:100,y:220,endX,endY:225});
  await drag('start',120);
  await drag('move',200);
  assert.deepEqual(await page.evaluate(()=>[held,angle]),[true,100]);
  await assert.rejects(drag('move',220,8));
  const t=performance.now(), keys=new Set();
  for(let i=0;i<15;i++) {await drag('move',210+i*10);keys.add((await view.frame(context)).imageKey);await wait(16);}
  assert(keys.size>1,'no intermediate frames');
  assert.deepEqual(await page.evaluate(()=>[held,angle]),[true,250]);
  await drag('end',360);
  assert.deepEqual(await page.evaluate(()=>[held,angle]),[false,260]);
  assert.match(await page.evaluate(()=>document.querySelector('canvas').style.transform),/rotateY\(26deg\)/);
  console.log({renderer,deviceScaleFactor,focusAndTab:4,rotated:26,distinctFrames:keys.size,ms:Math.round(performance.now()-t)});
} finally {await browser.close();}
