// Synthetic page only. Suppress cast delivery to exercise the screenshot fallback.
// Pass absolute runtime/current and browsers paths, as for projection-live.mjs.
import assert from 'node:assert/strict';
import path from 'node:path';
import {createRequire} from 'node:module';
import {EventEmitter} from 'node:events';
import {createView} from '../view.mjs';
const [runtime,browsers]=process.argv.slice(2);
assert(path.isAbsolute(runtime) && path.isAbsolute(browsers));
process.env.PLAYWRIGHT_BROWSERS_PATH=browsers;
const {chromium}=createRequire(path.join(runtime,'package.json'))('playwright');
const browser=await chromium.launch();
try {
  for(const deviceScaleFactor of [1,2]) {
    const context=await browser.newContext({viewport:{width:480,height:320},deviceScaleFactor});
    const page=await context.newPage();
    context.newCDPSession=async()=>Object.assign(new EventEmitter(),{send:async()=>{},detach:async()=>{}});
    await page.setContent('<style>dialog{width:280px;height:150px;background:#224;color:white}button{float:right}</style><p>Закрыто</p><dialog><button aria-label="Закрыть">×</button>Активность за день</dialog><script>let n=0;const d=document.querySelector("dialog");d.showModal();d.querySelector("button").onclick=()=>{n++;d.close()}</script>');
    const view=createView(async()=>context);await view.resize(480,320);await view.page();
    const before=await view.frame(context);const box=await page.getByRole('button',{name:'Закрыть'}).boundingBox();
    const args={x:box.x+box.width/2,y:box.y+box.height/2,expected:before};
    await view.manual('desktop/click',args);
    assert.deepEqual(await page.evaluate(()=>[n,document.querySelector('dialog').open]),[1,false]);
    const after=await view.frame(context);assert.notEqual(after.imageKey,before.imageKey,'projection must not retain the closed dialog');
    assert.equal(after.image,(await page.screenshot({type:'jpeg',quality:65,scale:'css'})).toString('base64'));
    await assert.rejects(view.manual('desktop/click',args));
    await context.close();console.log(`DPR ${deviceScaleFactor}: one click, dialog closed, new pixels shown; old frame rejected`);
  }
} finally {await browser.close();}
