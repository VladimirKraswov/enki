// Isolated UI acceptance. Run with a Playwright 1.x installation and Chromium:
// ENKI_PLAYWRIGHT=/absolute/path/to/playwright node services/hub/tests/remote-browser.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';

const { chromium } = createRequire(import.meta.url)(process.env.ENKI_PLAYWRIGHT || 'playwright');
const assets = new Map([['/remote', ['remote.html', 'text/html']], ['/remote.css', ['remote.css', 'text/css']],
  ['/remote.js', ['remote.js', 'text/javascript']], ['/remote-sync.js', ['remote-sync.js', 'text/javascript']],
  ...['remote-core.js','remote-navigation.js','remote-activity.js','remote-mobile.css','remote-dictation.js','remote-composer.js','remote-context.js','remote-work.js','remote-images.js','remote-queue.js','remote-signals.js','remote-projects.js','remote-schedules.js','remote-preview.js','remote-fields.js','remote-speech.js'].map(name => ['/'+name,[name,name.endsWith('.css')?'text/css':'text/javascript']])]);
// Keep production image restrictions. Playwright's waitForFunction itself
// requires eval; allow it only in this isolated fixture, never in production.
const CSP = (await readFile(new URL('../server.py',import.meta.url),'utf8')).match(/\('Content-Security-Policy',"([^"]+)"\)/)[1].replace("script-src 'self'","script-src 'self' 'unsafe-eval'");
const now = Date.now();
const chat = (id, title, directory) => ({ id, title, directory, time: { updated: now } });
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
let previewPNG=PNG;
const device = (id, name, sessions) => ({ id, name, online: true, updated: now, overview: { version: 'fixture-version', sessions, capabilities: { liveChat: true, attachments: true, questionFiles:true, firstFiles:true, providerUsage:true, remoteImages:true, queueActions:true,scheduleActions:true,createProject:true,projectlessChat:true,moveSession:true },
  projects: [...new Set(sessions.map(s => s.directory))], settings: { defaultPolicy: 'ask' },
  statuses: {}, providers: { connected: ['fixture','deepseek'], all: [
    { id: 'fixture', models: { fixture: { name: 'Fixture' }, blocked: { name:'Недоступная', access:{state:'unavailable'} } } },
    { id:'deepseek', auth:{configured:true}, models:{'deepseek-flash':{name:'DeepSeek Flash',access:{state:'unknown'},capabilities:{input:{image:true}}},'deepseek-v4-pro':{name:'DeepSeek Pro',access:{state:'unknown'}}} },
    { id:'not-connected', auth:{configured:false}, models:{fake:{name:'Не подключена',access:{state:'unknown'}}} }
  ] } } });
const devices = [device('desktop-a', 'Ноутбук', [chat('shared', 'Чат А', '/workspace/Альфа'), chat('second', 'Чат Б', '/workspace/Бета')]),
  device('desktop-b', 'Компьютер', [chat('shared', 'Чат В', 'C:\\projects\\Гамма')]),
  {...device('obsolete', 'Старое устройство', []), online:false},
  {...device('named-offline', 'Именованный не в сети', []), alias:'Именованный не в сети', online:false}];
const commands = [],projectResults=new Map();let createdCount=0;
let queueItems=[];
const queueResults=new Map(),scheduleResults=new Map();let scheduleItems=[];
let offline = false, preview = '', backlog = [], questions = [], previewDetails = [], canSteer = true, activeTurn = 'active';
let answerDictation;
// Playwright sees request creation before the test server finishes reading audio.
async function finishFixtureAudio(){
  const deadline=Date.now()+3000;
  while(!answerDictation&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,10));
  assert.equal(typeof answerDictation,'function');answerDictation();
}
const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (assets.has(url.pathname)) {
    const [file, type] = assets.get(url.pathname);
    res.writeHead(200, { 'Content-Type': type, 'Content-Security-Policy':CSP }); res.end(await readFile(new URL('../' + file, import.meta.url))); return;
  }
  const json = (data, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
  if (url.pathname === '/health') return offline ? json({ error: 'fixture offline' }, 503) : json({service:'enki-hub',apiVersion:1});
  if (url.pathname === '/api/remote/overview') return offline ? json({ error: 'fixture offline' }, 503) : json({ devices });
  if (url.pathname === '/api/remote/watch') return json({});
  if (url.pathname === '/api/remote/preview') {
    let raw='';for await(const chunk of req)raw+=chunk;const params=JSON.parse(raw);
    return json({versions:params.session==='created'?[{id:'f'.repeat(32),rev:2,title:'Демо-сайт',size:900,created:now/1000}]:[]});
  }
  if (url.pathname === '/api/remote/session') {
    const id = url.searchParams.get('session'), deviceId = url.searchParams.get('device');
    const fixture = devices.find(d => d.id === deviceId)?.overview.sessions.find(s => s.id === id);
    return json({ detail: fixture && { session: id, schedules:deviceId==='desktop-a' && id==='created'?scheduleItems.map(({prompt,model,runAt,...summary})=>summary):[], context:{tokens:32768,contextWindow:131072}, queue:{sessionID:id,items:queueItems,armed:false,corrections:[]}, questions, preview:{turn:activeTurn,canSteer,text:preview,tools:preview ? ['read'] : [],toolDetails:previewDetails}, messages: [...backlog,{ info: { role: 'assistant' }, parts: [{ type: 'text', text: 'История: ' + fixture.title }] }] }, updated: Date.now() });
  }
  if (url.pathname === '/api/remote/asr-preview') {
    for await (const _chunk of req) { /* synthetic PCM only */ }
    return json({text:'Предварительная фраза'});
  }
  if (url.pathname === '/api/remote/asr') {
    for await (const _chunk of req) { /* discard fixture audio */ }
    return new Promise(resolve => { answerDictation = () => { answerDictation = undefined; json({ text: 'Распознанный текст' }); resolve(); }; });
  }
  if (url.pathname === '/api/remote/command' && req.method === 'POST') {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const command = JSON.parse(raw); commands.push(command);
    const target = devices.find(d => d.id === command.device);
    if(command.kind.startsWith('schedule.')){
      assert.equal(command.device,'desktop-a');assert.equal(command.session,'created');
      const item=scheduleItems.find(t=>t.id===command.payload.id);assert(item);
      if(command.kind==='schedule.read')scheduleResults.set(command.id,{task:structuredClone(item)});
      else {
        assert.equal(command.payload.expected,item.revision);
        if(command.kind==='schedule.remove'){scheduleItems=scheduleItems.filter(t=>t.id!==item.id);scheduleResults.set(command.id,{removed:item.id});}
        else {
          const before=item.nextAt;
          if(command.kind==='schedule.update')Object.assign(item,command.payload.patch);
          if(command.kind==='schedule.toggle'){item.enabled=command.payload.enabled;item.state='ready';delete item.detail;}
          if(command.kind==='schedule.update' && !('minutes' in command.payload.patch) && !('mode' in command.payload.patch) && !('runAt' in command.payload.patch))assert.equal(item.nextAt,before);
          item.revision+='-updated';const {prompt,model,runAt,...summary}=item;scheduleResults.set(command.id,{summary:structuredClone(summary)});
        }
      }
    }
    if(['queue.hold','queue.release','queue.edit','queue.steer','queue.remove'].includes(command.kind)) {
      assert.equal(command.session,'created');
      const item=queueItems.find(i=>i.id===command.payload.item);assert(item);
      if(command.kind==='queue.hold')item.held=true;
      if(command.kind==='queue.release')delete item.held;
      if(command.kind==='queue.edit'){item.text=command.payload.text;delete item.held;}
      if(['queue.remove','queue.steer'].includes(command.kind))queueItems=queueItems.filter(i=>i.id!==item.id);
      queueResults.set(command.id,command.kind==='queue.remove'?{removed:item.id}:command.kind==='queue.steer'?{receipt:{id:'queued-steer',state:'accepted'}}:structuredClone({itemId:item.id,item:queueItems.find(i=>i.id===item.id)}));
    }
    if (command.kind === 'session.create') {
      const id=createdCount++===0?'created':command.payload.projectless?'outside-created':'project-created';
      const directory=command.payload.projectless?'/Users/fixture/.local/share/enki/workspaces/chats/11111111-2222-3333-4444-555555555555':command.payload.projectName?'/workspace/'+command.payload.projectName:command.payload.directory;
      const session=chat(id,id==='created'?'Новый тестовый чат':command.payload.projectless?'Чат вне проекта':'Первый чат проекта',directory);
      target.overview.sessions.push(session);if(!target.overview.projects.includes(directory))target.overview.projects.push(directory);
      projectResults.set(command.id,{session});
    }
    if(command.kind==='session.move') {
      const session=target.overview.sessions.find(s=>s.id===command.session);assert.equal(session.directory,command.payload.from);
      session.directory=command.payload.projectless?'/Users/fixture/.local/share/enki/chats/22222222-3333-4444-5555-666666666666':command.payload.projectName?'/workspace/'+command.payload.projectName:command.payload.directory;
      projectResults.set(command.id,{session:structuredClone(session)});
    }
    return json({ id: command.id, state: 'queued' });
  }
  if (url.pathname === '/api/remote/command') {
    const command=commands.find(c=>c.id===url.searchParams.get('id'));
    if(command?.kind==='provider.usage')return json({id:command.id,state:'done',result:{balance:{entries:[{currency:'USD',total:15.5,toppedUp:10,granted:5.5}]}}});
    if(scheduleResults.has(command?.id))return json({id:command.id,state:'done',result:scheduleResults.get(command.id)});
    if(projectResults.has(command?.id))return json({id:command.id,state:'done',result:projectResults.get(command.id)});
    if(queueResults.has(command?.id))return json({id:command.id,state:'done',result:queueResults.get(command.id)});
    if(command?.kind==='image.read') {
      assert.equal(command.session,'created');assert.equal(command.payload.message,'image-message');assert.equal(command.payload.part,'image-part');
      const url='data:image/png;base64,'+previewPNG,offset=command.payload.offset,next=Math.min(url.length,offset+192*1024);
      return json({id:command.id,state:'done',result:{data:url.slice(offset,next),offset,next,total:url.length,digest:'fixture'}});
    }
    return json({ state: 'done', result: { session: { id: 'created' } } });
  }
  json({ error: 'not found' }, 404);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
let browser;
try {
  browser = await chromium.launch({ executablePath: process.env.ENKI_CHROMIUM });
  const page = await browser.newPage({ viewport: { width: 320, height: 650 }, colorScheme: 'light', serviceWorkers: 'block', hasTouch:true });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }) } });
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => { window.copiedCode = text; } }, configurable: true });
    window.signalNotes=[];window.signalVibrations=[];
    Object.defineProperty(navigator,'vibrate',{value:pattern=>{window.signalVibrations.push(pattern);return true;},configurable:true});
    window.AudioContext = class {
      state='running'; destination={};currentTime=0;
      createOscillator(){const node={frequency:{value:0},connect(){},disconnect(){},start(){window.signalNotes.push(node.frequency.value);},stop(){node.onended?.();}};return node;}
      resume(){return Promise.resolve();}
      createMediaStreamSource(){return {connect(){},disconnect(){}};}
      createGain(){return {gain:{value:1,setValueAtTime(){},linearRampToValueAtTime(){},exponentialRampToValueAtTime(){}},connect(){},disconnect(){}};}
      createAnalyser(){return {fftSize:1024,connect(){},disconnect(){},getFloatTimeDomainData(data){for(let i=0;i<data.length;i++)data[i]=window.voiceSignal?Math.sin(i*.09)*.05:0;}};}
      createScriptProcessor(){const node={connect(){},disconnect(){clearInterval(node.timer);},onaudioprocess:null};node.timer=setInterval(()=>{const data=new Float32Array(1600);for(let i=0;i<data.length;i++)data[i]=window.voiceSignal?Math.sin(i*.09)*.05:0;node.onaudioprocess?.({inputBuffer:{sampleRate:16000,getChannelData:()=>data}});},100);return node;}
      close(){this.state='closed';return Promise.resolve();}
    };
    window.MediaRecorder = class extends EventTarget {
      static isTypeSupported(type) { return type === 'audio/mp4'; }
      constructor(_stream, options) { super(); this.mimeType = options.mimeType; }
      start() { this.state = 'recording'; }
      stop() { this.state = 'inactive'; this.dispatchEvent(Object.assign(new Event('dataavailable'), { data: new Blob(['fixture']) })); this.dispatchEvent(new Event('stop')); }
    };
  });
  page.setDefaultTimeout(5000);
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${server.address().port}/remote`);
  await page.locator('#connection.online').waitFor();
  const menu = page.getByRole('button', { name: 'Открыть меню' });
  const openMenu = async () => { if (!await page.locator('#workspace-drawer').evaluate(n=>n.open)) await menu.click(); };
  const sync = async () => { await page.evaluate(() => window.dispatchEvent(new Event('online'))); };
  const nav = page.getByRole('navigation');
  await page.locator('#connection').click();
  const choices = page.getByRole('combobox',{name:'Компьютер',exact:true});
  await page.locator('#devices-dialog').evaluate(node => Promise.all(node.getAnimations().map(animation=>animation.finished)));
  assert.equal(await page.locator('#devices-dialog').evaluate(node => node.getBoundingClientRect().right), 320);
  assert.equal(await page.locator('#device-name').textContent(),'Ноутбук');
  assert.equal(await page.locator('#device-status').textContent(),'В сети');
  if(process.env.ENKI_RIGHT_SCREENSHOT) await page.screenshot({path:process.env.ENKI_RIGHT_SCREENSHOT});
  assert.deepEqual(await choices.locator('option').allTextContents(),['Ноутбук · в сети','Компьютер · в сети','Именованный не в сети · нет связи']);
  await page.getByRole('dialog',{name:'Enki',exact:true}).getByRole('button',{name:'Закрыть'}).click();
  await openMenu();
  if (process.env.ENKI_DRAWER_SCREENSHOT) await page.screenshot({path:process.env.ENKI_DRAWER_SCREENSHOT});
  assert.equal(await menu.getAttribute('aria-expanded'),'true');
  await page.keyboard.press('Escape');
  await page.waitForFunction(()=>document.querySelector('.menu-toggle').getAttribute('aria-expanded')==='false');
  await openMenu();
  const dialog = page.getByRole('dialog', { name: 'Проекты и чаты' });
  await nav.getByRole('button', { name: 'Проекты и чаты' }).click();
  // A project-only update must refresh the open list even when sessions did not change.
  devices[0].overview.projects.push('/workspace/Без-чатов');
  await dialog.getByRole('heading', { name: 'Без-чатов', exact: true }).waitFor();
  await dialog.getByRole('combobox', { name: 'Проект' }).selectOption('/workspace/Бета');
  assert.equal(await dialog.getByText('Чат А', { exact: true }).count(), 0);
  await dialog.getByRole('button', { name: /Чат Б/ }).waitFor();
  await dialog.getByRole('combobox', { name: 'Проект' }).selectOption('');
  await dialog.getByRole('button', { name: /Чат А/ }).click();
  await page.getByText('История: Чат А').waitFor();
  assert.match(await page.locator('#snapshot-status').textContent(), /Данные компьютера:.*fixture-version/);
  const contextMeter=page.locator('#context-meter');
  assert.equal(await page.locator('#context-percent').textContent(),'25%');
  await contextMeter.click();
  const contextDialog=page.getByRole('dialog',{name:'Контекст диалога'});
  await contextDialog.waitFor();
  assert.match(await page.locator('#context-value').textContent(),/Заполнено: 25%/);
  await contextDialog.getByRole('button',{name:'Закрыть'}).click();
  const oldChoice=await page.locator('#model').inputValue();
  await page.locator('#model').evaluate(n=>{n.value='deepseek\ndeepseek-flash';});
  await contextMeter.click();await contextDialog.getByText(/Баланс: 15.5 USD/).waitFor();
  await contextDialog.getByRole('button',{name:'Закрыть'}).click();
  assert.equal(commands.pop().kind,'provider.usage');await page.locator('#model').evaluate((n,v)=>{n.value=v;},oldChoice);
  const prompt = page.getByRole('textbox', { name: 'Сообщение', exact: true });
  await prompt.fill('Черновик ноутбука');
  await page.getByRole('button', { name: 'Надиктовать' }).click();
  await page.getByRole('button',{name:'Завершить запись'}).waitFor();
  assert.equal(await page.locator('#dictation-wave').getAttribute('d'),'M0 12 L320 12');
  await page.evaluate(()=>window.voiceSignal=true);
  await page.getByText('Предварительная фраза',{exact:true}).waitFor();
  assert.notEqual(await page.locator('#dictation-wave').getAttribute('d'),'M0 12 L320 12');
  assert.equal(await prompt.inputValue(),'Черновик ноутбука');
  assert.equal(await page.locator('.send-button').isDisabled(),true);
  if(process.env.ENKI_VOICE_SCREENSHOT)await page.screenshot({path:process.env.ENKI_VOICE_SCREENSHOT});
  await prompt.fill('Черновик ноутбука правка');
  const asrRequest = page.waitForRequest('**/api/remote/asr');
  await page.getByRole('button', { name: 'Завершить запись' }).click();
  await asrRequest;
  await page.locator('#connection').click(); await page.getByRole('combobox', { name: 'Компьютер', exact: true }).selectOption('desktop-b');
  await dialog.getByRole('button', { name: /Чат В/ }).click();
  await page.getByText('История: Чат В').waitFor();
  assert.equal(await prompt.inputValue(), '');
  answerDictation();
  await page.getByText('Диктовка сохранена в черновике исходного чата.').waitFor();
  assert.equal(await prompt.inputValue(), '');
  assert.equal(commands.length, 0);
  assert.equal(await page.getByText('История: Чат А').count(), 0);
  await prompt.fill('Другой черновик');
  await page.locator('#connection').click(); await page.getByRole('combobox', { name: 'Компьютер', exact: true }).selectOption('desktop-a');
  await dialog.getByRole('button', { name: /Чат А/ }).click();
  assert.equal(await prompt.inputValue(), 'Черновик ноутбука правка Распознанный текст');
  // Native Chromium touch input: drag previews a titled neighbor; release commits,
  // reverse returns to the original scoped draft without reordering the swipe ring.
  const touch = await page.context().newCDPSession(page);
  const finger = (type,x,y) => touch.send('Input.dispatchTouchEvent',{type,touchPoints:type==='touchEnd'?[]:[{x,y}],modifiers:0});
  await page.locator('#session-picker').click();
  await dialog.getByRole('button',{name:/Чат Б/}).click(); await page.getByText('История: Чат Б').waitFor();
  await page.locator('#session-picker').click();
  await dialog.getByRole('button',{name:/Чат А/}).click(); await page.getByText('История: Чат А').waitFor();
  await finger('touchStart',250,240); await finger('touchMove',210,240); await finger('touchMove',130,240);
  assert.equal(await page.locator('#swipe-neighbor .swipe-title').textContent(),'Чат Б');
  assert.notEqual(await page.locator('#conversation').evaluate(n=>getComputedStyle(n).transform),'none');
  if(process.env.ENKI_SWIPE_SCREENSHOT) await page.screenshot({path:process.env.ENKI_SWIPE_SCREENSHOT});
  await finger('touchEnd'); await page.waitForFunction(()=>document.querySelector('#session-title').textContent==='Чат Б');
  await page.locator('#messages').getByText('История: Чат Б').waitFor();
  await finger('touchStart',80,240); await finger('touchMove',130,240); await finger('touchMove',220,240); await finger('touchEnd');
  await page.waitForFunction(()=>document.querySelector('#session-title').textContent==='Чат А');
  await page.locator('#messages').getByText('История: Чат А').waitFor();
  assert.equal(await prompt.inputValue(),'Черновик ноутбука правка Распознанный текст');
  // A short drag cancels; vertical scrolling is never interpreted as navigation.
  await finger('touchStart',240,240); await finger('touchMove',210,240); await finger('touchEnd');
  await page.waitForFunction(()=>document.querySelector('#conversation').style.transform==='');
  assert.equal(await page.locator('#session-title').textContent(),'Чат А');
  await finger('touchStart',160,260); await finger('touchMove',164,200); await finger('touchEnd');
  assert.equal(await page.locator('#session-title').textContent(),'Чат А');
  // Isolated owner question: the submit must actually be in the form.
  questions=[{id:'question-1',questions:[{question:'Выберите вариант',options:[{label:'Первый'},{label:'Второй'}],custom:true}]}];
  await sync();
  await page.getByText('Выберите вариант').waitFor();
  assert.equal(await page.getByRole('button',{name:'Ответить',exact:true}).count(),1);
  const buttons=await page.locator('.question-actions').boundingBox();
  const alerts=await page.locator('#alerts').boundingBox();
  assert(buttons && alerts && buttons.y>=alerts.y && buttons.y+buttons.height<=alerts.y+alerts.height,'answer buttons must be visible without scrolling the question');
  if (process.env.ENKI_QUESTION_SCREENSHOT) await page.screenshot({path:process.env.ENKI_QUESTION_SCREENSHOT});
  await page.getByLabel('Второй').check();
  await page.getByRole('button',{name:'Ответить',exact:true}).click();
  await page.getByText('Компьютер принял команду',{exact:true}).waitFor();
  assert.equal(commands.length,1);assert.equal(commands[0].kind,'question.reply');
  assert.deepEqual(commands[0].payload,{id:'question-1',answers:[['Второй']]});
  questions=[{id:'with-files',questions:[{question:'Пришлите пояснение',custom:true}]}];commands.length=0;await sync();
  await page.getByText('Пришлите пояснение').waitFor();
  const field=page.locator('.question-fields');
  await field.getByRole('button',{name:'Надиктовать в поле'}).click();
  const audioRequest=page.waitForRequest('**/api/remote/asr');
  await field.getByRole('button',{name:'Завершить запись'}).click();await audioRequest;await finishFixtureAudio();
  await page.waitForFunction(()=>document.querySelector('.question-fields textarea')?.value==='Распознанный текст');
  await field.locator('input[type=file]:not([capture])').setInputFiles({name:'reply.txt',mimeType:'text/plain',buffer:Buffer.from('answer')});
  assert.equal(await field.locator('input[capture]').getAttribute('capture'),'environment');
  await page.getByRole('button',{name:'Ответить',exact:true}).click();
  await page.waitForFunction(()=>document.querySelector('#toast')?.textContent==='Компьютер принял команду');
  assert.equal(commands.length,1);assert.equal(commands[0].kind,'question.reply.files');assert.equal(commands[0].payload.attachments[0].filename,'reply.txt');
  assert.deepEqual(commands[0].payload.answers,[['Распознанный текст']]);assert.deepEqual(commands[0].payload.fields,[0]);
  questions=[{id:'question-2',questions:[{question:'Дополните ответ',options:[],custom:true},{question:'Отметьте пункты',multiple:true,options:[{label:'Альфа'},{label:'Бета'}],custom:false}]}];
  commands.length=0;await sync();
  await page.getByText('Дополните ответ').waitFor();
  await page.getByPlaceholder('Ваш ответ').fill('Проверка');
  await page.getByLabel('Альфа').check();await page.getByLabel('Бета').check();
  await page.getByRole('button',{name:'Ответить',exact:true}).click();
  await page.waitForFunction(()=>document.querySelector('#toast')?.textContent==='Компьютер принял команду');
  assert.equal(commands.length,1);assert.deepEqual(commands[0].payload,{id:'question-2',answers:[['Проверка'],['Альфа','Бета']]});
  questions=[];commands.length=0;await sync();
  await openMenu(); await nav.getByRole('button', { name: 'Новый чат' }).click();
  const create = page.getByRole('button', { name: 'Создать чат', exact: true });
  await create.click();
  await page.getByText('История: Новый тестовый чат').waitFor();
  assert.equal(commands.length, 1);
  assert.equal(commands[0].kind, 'session.create');
  assert.equal(commands[0].device, 'desktop-a');
  assert.equal(commands[0].payload.prompt, '');
  const body = () => page.evaluate(() => ({ width: document.documentElement.scrollWidth, color: getComputedStyle(document.body).backgroundColor }));
  assert.deepEqual(await body(), { width: 320, color: 'rgb(246, 245, 242)' });
  if (process.env.ENKI_REMOTE_SCREENSHOT) await page.screenshot({ path: process.env.ENKI_REMOTE_SCREENSHOT });
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  assert.deepEqual(await body(), { width: 320, color: 'rgb(25, 24, 23)' });
  // Project navigation hides only app-owned chat workspaces, not their chats.
  const legacyChat=chat('legacy-outside','Отдельный старый чат','/Users/fixture/.local/share/enki/chats/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee');
  devices[0].overview.sessions.push(legacyChat);devices[0].overview.projects.push(legacyChat.directory);await sync();
  await prompt.fill('Черновик перед переносом');
  await openMenu();await nav.getByRole('button',{name:'Переместить чат',exact:true}).click();
  const moveDialog=page.getByRole('dialog',{name:'Переместить чат',exact:true});await moveDialog.waitFor();
  await page.locator('#move-mode').selectOption('outside');
  if(process.env.ENKI_MOVE_SCREENSHOT)await page.screenshot({path:process.env.ENKI_MOVE_SCREENSHOT});
  await moveDialog.getByRole('button',{name:'Переместить',exact:true}).click();await moveDialog.waitFor({state:'hidden'});
  assert.equal(commands.at(-1).kind,'session.move');assert.equal(commands.at(-1).payload.projectless,true);
  assert.equal(await prompt.inputValue(),'Черновик перед переносом');
  await openMenu();await nav.getByRole('button',{name:'Переместить чат',exact:true}).click();await moveDialog.waitFor();
  await page.locator('#move-mode').selectOption('project');await page.locator('#move-project').selectOption('/workspace/Бета');
  assert(!((await page.locator('#move-project option').allTextContents()).some(text=>text==='aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee')));
  await moveDialog.getByRole('button',{name:'Переместить',exact:true}).click();await moveDialog.waitFor({state:'hidden'});
  assert.equal(devices[0].overview.sessions.find(s=>s.id==='created').directory,'/workspace/Бета');
  assert.equal(await prompt.inputValue(),'Черновик перед переносом');await prompt.fill('');
  await openMenu();await nav.getByRole('button',{name:'Новый чат',exact:true}).click();
  await page.locator('#new-mode').selectOption('outside');
  assert.equal(await page.locator('#new-project-field').isVisible(),false);
  if(process.env.ENKI_OUTSIDE_SCREENSHOT)await page.screenshot({path:process.env.ENKI_OUTSIDE_SCREENSHOT});
  await page.getByRole('button',{name:'Создать чат',exact:true}).click();await page.getByText('История: Чат вне проекта',{exact:true}).waitFor();
  assert.equal(commands.at(-1).payload.projectless,true);assert.equal(commands.at(-1).payload.directory,undefined);
  await openMenu();await nav.getByRole('button',{name:'Новый проект',exact:true}).click();
  assert.equal(await page.locator('#new-mode').inputValue(),'new');
  await page.locator('#new-project-name').fill('Мобильный проект');
  const projectSubmit=await page.locator('#new-submit').boundingBox();assert(projectSubmit.y>=0 && projectSubmit.y+projectSubmit.height<=page.viewportSize().height,'project submit must stay visible on mobile');
  const firstPrompt=await page.locator('#new-first summary').boundingBox();assert(firstPrompt.y+firstPrompt.height<=projectSubmit.y,'optional prompt disclosure must not be clipped by the fixed action');
  if(process.env.ENKI_NEW_PROJECT_SCREENSHOT)await page.screenshot({path:process.env.ENKI_NEW_PROJECT_SCREENSHOT});
  await page.emulateMedia({colorScheme:'light'});if(process.env.ENKI_NEW_PROJECT_LIGHT_SCREENSHOT)await page.screenshot({path:process.env.ENKI_NEW_PROJECT_LIGHT_SCREENSHOT});await page.emulateMedia({colorScheme:'dark'});
  await page.getByRole('button',{name:'Создать проект и чат',exact:true}).click();await page.getByText('История: Первый чат проекта',{exact:true}).waitFor();
  assert.equal(commands.at(-1).payload.projectName,'Мобильный проект');assert.equal(commands.at(-1).payload.directory,undefined);
  await openMenu();await nav.getByRole('button',{name:'Проекты и чаты',exact:true}).click();
  await dialog.getByRole('combobox',{name:'Проект',exact:true}).selectOption('@outside');
  assert.equal(await dialog.getByRole('heading',{name:'Вне проекта',exact:true}).count(),1);
  await dialog.getByRole('button',{name:/Отдельный старый чат/}).waitFor();await dialog.getByRole('button',{name:/Чат вне проекта/}).waitFor();
  assert(!((await page.locator('#project-filter option').allTextContents()).some(text=>text==='aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee')));
  await dialog.getByRole('combobox',{name:'Проект',exact:true}).selectOption('');
  await dialog.getByRole('button',{name:/Новый тестовый чат/}).click();await page.getByText('История: Новый тестовый чат').waitFor();
  const id = 'created';
  const modelPicker=page.getByRole('combobox',{name:'Модель',exact:true});
  assert.deepEqual(await modelPicker.locator('option').allTextContents(),['Fixture','DeepSeek Flash · доступность не проверена','DeepSeek Pro · доступность не проверена']);
  await modelPicker.selectOption('deepseek\ndeepseek-flash');
  await page.getByText('Компьютер принял команду',{exact:true}).waitFor();
  assert.equal(commands.at(-1).kind,'model.set');
  assert.deepEqual(commands.at(-1).payload.model,{providerID:'deepseek',modelID:'deepseek-flash'});
  // Visible synthetic screenshot, not a physical phone photo or private file.
  previewPNG=await page.evaluate(()=>{const canvas=document.createElement('canvas');canvas.width=320;canvas.height=180;const ctx=canvas.getContext('2d');ctx.fillStyle='#365875';ctx.fillRect(0,0,320,180);ctx.fillStyle='#fff';ctx.font='20px sans-serif';ctx.fillText('Проверка изображения',24,90);return canvas.toDataURL('image/png').split(',')[1];});
  // Attachment-only send prepares image and text files in the browser.
  await page.locator('#file-input').setInputFiles([
    { name: 'screenshot.png', mimeType: 'image/png', buffer: Buffer.from(previewPNG, 'base64') },
    { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('Проверка вложения') },
  ]);
  await page.locator('.attachment-chip').nth(1).waitFor();
  assert.equal(await page.locator('.attachment-chip').count(), 2);
  assert.equal(await page.locator('.attachment-chip img').evaluate(image=>image.decode().then(()=>image.naturalWidth>0,()=>false)),true,'pending thumbnail must load under production CSP');
  await page.getByRole('button',{name:'Открыть вложение: screenshot.png',exact:true}).click();
  await page.locator('#image-full').waitFor({state:'visible'});
  assert.equal(await page.locator('#image-full').evaluate(image=>image.naturalWidth),320);
  await page.getByRole('button',{name:'Масштаб 100%',exact:true}).click();
  assert.equal(await page.locator('#image-zoom').getAttribute('aria-pressed'),'true');
  await page.getByRole('button',{name:'Закрыть изображение',exact:true}).click();
  await openMenu();
  page.once('dialog', dialog => dialog.dismiss());
  await nav.getByRole('button', {name:'Обновить приложение'}).click();
  assert.equal(await page.locator('.attachment-chip').count(), 2);
  await page.getByRole('button',{name:'Закрыть меню'}).click();
  assert.equal(await prompt.inputValue(), '');
  if (process.env.ENKI_ATTACH_SCREENSHOT) await page.screenshot({path:process.env.ENKI_ATTACH_SCREENSHOT});
  await page.locator('.send-button').click();
  await page.waitForFunction(() => document.querySelectorAll('.attachment-chip').length === 0);
  const attachmentCommand = commands.at(-1);
  assert.equal(attachmentCommand.kind, 'prompt');
  assert.equal(attachmentCommand.payload.text, '');
  assert.equal(attachmentCommand.payload.attachments.length, 2);
  assert.equal(attachmentCommand.payload.attachments[0].filename, 'screenshot.jpg');
  assert.equal(attachmentCommand.payload.attachments[0].mime, 'image/jpeg');
  assert.match(attachmentCommand.payload.attachments[0].url, /^data:image\/jpeg;base64,/);
  assert.equal(attachmentCommand.payload.attachments[1].filename, 'notes.txt');
  assert.equal(attachmentCommand.payload.attachments[1].mime, 'text/plain');
  assert.equal(Buffer.from(attachmentCommand.payload.attachments[1].url.split(',')[1], 'base64').toString('utf8'), 'Проверка вложения');
  await prompt.fill('Обычное задание'); await page.locator('.send-button').click();
  await page.waitForFunction(()=>!document.querySelector('#prompt').value);
  assert.equal(commands.at(-1).payload.text,'Обычное задание');
  assert.deepEqual(commands.at(-1).payload.model,{providerID:'deepseek',modelID:'deepseek-flash'});
  assert.equal(commands.at(-1).session,id);
  await prompt.fill('Черновик после обновления');
  await openMenu();
  const refreshed=page.waitForEvent('load');
  await nav.getByRole('button',{name:'Обновить приложение'}).click();
  await refreshed;
  await page.getByText('История: Новый тестовый чат').waitFor();
  assert.equal(await prompt.inputValue(),'Черновик после обновления');
  await prompt.fill('');
  devices[0].overview.capabilities = { liveChat:true, attachments:true, remoteImages:true, queueActions:true,scheduleActions:true,createProject:true,projectlessChat:true,moveSession:true };
  devices[0].overview.statuses[id] = {type:'busy'};
  preview = [
    '## Итог проверки', '**Проверяю** `файл` <img src=x>', '- Первый пункт', '- Второй пункт', '> Важное замечание',
    '[Документация](https://example.com/docs) и [опасная ссылка](javascript:alert(1))',
    '```js\nconst html = "<script>alert(1)</script>";\n```', '| Поле | Значение |', '| --- | --- |', '| Имя | Тест |',
  ].join('\n');
  await sync(); const live = page.locator('article[data-key="preview"]');
  await live.locator('h2').getByText('Итог проверки').waitFor();
  assert.equal(await live.locator('strong').textContent(), 'Проверяю');
  assert.deepEqual(await live.locator('li').allTextContents(), ['Первый пункт', 'Второй пункт']);
  assert.equal(await live.locator('blockquote').textContent(), 'Важное замечание');
  assert.equal(await live.locator('a').count(), 1);
  assert.equal(await live.locator('a').getAttribute('href'), 'https://example.com/docs');
  assert.equal(await live.locator('a').getAttribute('target'), '_blank');
  assert.match(await live.locator('a').getAttribute('rel'), /noopener/);
  assert.match(await live.locator('p').allTextContents().then(x=>x.join(' ')), /опасная ссылка/);
  assert.equal(await live.locator('script').count(), 0);
  assert.equal(await live.locator('img').count(), 0);
  assert.equal(await live.locator('.code-card pre').textContent(), 'const html = "<script>alert(1)</script>";');
  assert.equal(await live.locator('.code-language').textContent(), 'js');
  assert.deepEqual(await live.locator('td').allTextContents(), ['Имя', 'Тест']);
  await live.getByRole('button', { name: 'Копировать код' }).click();
  await page.waitForFunction(() => window.copiedCode?.includes('const html'));
  assert.equal(await live.locator('.code-copy').textContent(), 'Скопировано');
  assert.equal(await page.locator('#messages img').count(),0);
  const projected = await page.evaluate(async()=>{const {previewMessages}=await import('/remote-activity.js');const input={messages:[{info:{id:'durable',role:'assistant'},parts:[{id:'tool',callID:'same',type:'tool',state:{status:'running'}}]}],preview:{toolDetails:[{id:'tool',callID:'same',type:'tool',state:{status:'completed',output:'done'}}]}};const result=previewMessages(input,false);return {count:result.length,status:result[0].parts[0].state.status,original:input.messages[0].parts[0].state.status};});
  assert.deepEqual(projected,{count:1,status:'completed',original:'running'});
  if (process.env.ENKI_CHAT_SCREENSHOT) await page.screenshot({path:process.env.ENKI_CHAT_SCREENSHOT});
  await page.evaluate(()=>window.firstRow=document.querySelector('#messages article'));
  preview = 'Продолжаю проверку';
  previewDetails=[{id:'running-1',callID:'running-1',type:'tool',tool:'bash',state:{status:'running',input:{command:'npm run build',description:'Проверка сборки'},output:'Собираю интерфейс…',time:{start:Date.now()}}}];
  await sync(); await page.getByText(preview).waitFor();
  await page.getByText('Команда в терминале',{exact:true}).waitFor();
  assert.equal(await page.locator('.activity-detail').textContent(),'Проверка сборки');
  const runningCard=page.locator('article[data-key="remote-tool-running-1"]');
  await runningCard.locator('summary').click();
  await runningCard.getByText('Собираю интерфейс…',{exact:true}).waitFor();
  assert.match(await runningCard.textContent(),/npm run build/);
  if(process.env.ENKI_LIVE_SCREENSHOT) await page.screenshot({path:process.env.ENKI_LIVE_SCREENSHOT});
  previewDetails=[];
  assert(await page.evaluate(()=>window.firstRow===document.querySelector('#messages article')));
  assert.equal(await page.getByRole('button',{name:'Уточнить сейчас'}).count(),0);
  assert.equal(await page.getByRole('button',{name:'В очередь'}).count(),0);
  const primary=page.locator('#primary-action');
  assert.equal(await page.locator('.stop-button').count(),0);
  assert.equal(await primary.getAttribute('aria-label'),'Остановить сессию');
  await prompt.fill('   ');assert.equal(await primary.getAttribute('aria-label'),'Остановить сессию');
  await prompt.fill('Следующее задание');
  assert.equal(await primary.getAttribute('aria-label'),'Добавить в очередь');
  await page.getByRole('button',{name:'Скорректировать сейчас',exact:true}).waitFor();
  if(process.env.ENKI_COMPOSER_DRAFT_SCREENSHOT)await page.screenshot({path:process.env.ENKI_COMPOSER_DRAFT_SCREENSHOT});
  await prompt.fill('');assert.equal(await primary.getAttribute('aria-label'),'Остановить сессию');
  assert.equal(await page.locator('#correct-now').isVisible(),false);
  if(process.env.ENKI_CONTEXT_SCREENSHOT)await page.screenshot({path:process.env.ENKI_CONTEXT_SCREENSHOT});
  if(process.env.ENKI_COMPOSER_STOP_SCREENSHOT)await page.screenshot({path:process.env.ENKI_COMPOSER_STOP_SCREENSHOT});
  await page.locator('#file-input').setInputFiles({name:'only.txt',mimeType:'text/plain',buffer:Buffer.from('файл')});
  await page.getByRole('button',{name:'Убрать only.txt'}).waitFor();
  assert.equal(await primary.getAttribute('aria-label'),'Добавить в очередь');
  await page.getByRole('button',{name:'Убрать only.txt'}).click();
  assert.equal(await primary.getAttribute('aria-label'),'Остановить сессию');
  await prompt.fill('Уточнение текущего задания');
  await page.getByRole('button',{name:'Скорректировать сейчас',exact:true}).click();
  await page.waitForFunction(()=>!document.querySelector('#prompt').value);
  assert.equal(commands.at(-1).payload.steerText,'Уточнение текущего задания');
  assert.equal(commands.at(-1).payload.queueText,undefined);
  assert.equal(commands.at(-1).payload.turn,'active');
  assert.equal(await primary.getAttribute('aria-label'),'Остановить сессию');
  // A pointer-down cannot turn into a different command after a new live turn.
  const beforeRace=commands.length;
  await primary.dispatchEvent('pointerdown');activeTurn='changed-turn';await sync();
  await page.waitForFunction(async()=>{const {state}=await import('/remote-core.js');return state.detail?.preview?.turn==='changed-turn';});
  await primary.evaluate(node=>node.click());
  await page.getByText('Действие изменилось. Проверьте кнопку перед повторным нажатием.').waitFor();
  assert.equal(commands.length,beforeRace);
  activeTurn='active';await sync();
  await page.waitForFunction(async()=>{const {state}=await import('/remote-core.js');return state.detail?.preview?.turn==='active';});
  await prompt.fill('Потом');
  await page.locator('#file-input').setInputFiles({ name: 'later.txt', mimeType: 'text/plain', buffer: Buffer.from('в очередь') });
  await page.locator('.attachment-chip').waitFor();
  await page.locator('.send-button').click(); await page.waitForFunction(()=>!document.querySelector('#prompt').value);
  assert.equal(commands.at(-1).payload.queueText,'Потом');
  assert.equal(commands.at(-1).payload.attachments[0].filename, 'later.txt');
  assert.equal(commands.at(-1).payload.turn,'active');
  devices[0].online=false; await sync();
  await page.locator('#connection[aria-label="Панель Enki: Нет связи с компьютером"]').waitFor();
  assert.equal(await page.locator('#session-title').textContent(),'Новый тестовый чат');
  assert.equal(await primary.isDisabled(),true);
  devices[0].online=true; await sync(); await page.locator('#connection.online').waitFor();
  backlog = [
    { info: { id: 'tool-demo', role: 'assistant' }, parts: [
      { id: 'reason-1', type: 'reasoning', text: 'Проверяю данные' },
      { id: 'call-1', type: 'tool', tool: 'bash', callID: 'call-1', state: { status: 'error', title: 'Проверка файла', input: { command: 'echo hi' }, error: 'Файл не найден', time: { start: 1000, end: 2200 } } },
      { id: 'call-2', type: 'tool', tool: 'read', callID: 'call-2', state: { status: 'completed', title: 'Чтение', input: { path: 'a.txt' }, output: 'ok' } },
      { id: 'call-3', type: 'tool', tool: 'write', callID: 'call-3', state: { status: 'completed', title: 'Запись', input: { path: 'b.txt' }, output: 'ok' } },
    ] },
    { info: { id: 'error-demo', role: 'assistant', error: { name: 'Error', message: 'Понятная ошибка' } }, parts: [] },
  ];
  await sync(); await page.getByText('Понятная ошибка', { exact: true }).waitFor();
  assert.equal(await page.locator('.work-thread .tool-work').count(), 3);
  assert.equal(await page.locator('.work-thread .work-reasoning').textContent(),'Проверяю данные');
  assert.equal(await page.locator('.work-thread').evaluate(node => node.open), true);
  assert.equal(await page.locator('.tool-work').first().evaluate(node => node.open), true);
  assert.match(await page.locator('.tool-work summary').first().textContent(), /Ошибка.*1,2 с/);
  assert.deepEqual(await page.locator('.tool-work').first().locator('.work-label').allTextContents(), ['Запрос', 'Ошибка']);
  assert.match(await page.locator('.tool-work').first().textContent(), /echo hi/);
  assert.match(await page.locator('.tool-work').first().textContent(), /Файл не найден/);
  await page.locator('.tool-work').nth(1).locator('summary').click();
  assert.deepEqual(await page.locator('.tool-work').nth(1).locator('.work-label').allTextContents(), ['Запрос', 'Результат']);
  assert.match(await page.locator('.tool-work').nth(1).textContent(), /ok/);
  // Multiple adjacent reasoning/tool-only messages become one collapsed row.
  backlog=[
    {info:{id:'image-message',role:'user'},parts:[{id:'image-part',type:'file',mime:'image/png',filename:'Отправленная.png'}]},
    ...['Первое рассуждение','Второе рассуждение','Третье рассуждение'].map((text,i)=>({info:{id:'compact-'+i,role:'assistant',modelID:'fixture'},parts:[{id:'thinking-'+i,type:'reasoning',text}]})),
    {info:{id:'compact-tool',role:'assistant',modelID:'fixture'},parts:[{id:'compact-call',type:'tool',tool:'read',state:{status:'completed',output:'Готово'}}]},
  ];
  await sync();await page.getByText('Рассуждения: 3 · действия: 1',{exact:true}).waitFor();
  assert.equal(await page.locator('.work-thread').count(),1);
  assert.equal(await page.locator('.work-thread').evaluate(n=>n.open),false);
  assert.match(await page.locator('.work-thread > summary').textContent(),/Рассуждения: 3 · действия: 1/);
  assert.equal(await page.locator('article.assistant .message-role').filter({hasText:/^fixture$/}).count(),1); // no repeated model headings for work
  await page.locator('.work-thread > summary').click();
  assert.match(await page.locator('.work-reasoning').textContent(),/Первое рассуждение\n\nВторое рассуждение\n\nТретье рассуждение/);
  await sync();assert.equal(await page.locator('.work-thread').evaluate(n=>n.open),true);
  await page.locator('.work-thread > summary').click();
  if(process.env.ENKI_COMPACT_SCREENSHOT)await page.screenshot({path:process.env.ENKI_COMPACT_SCREENSHOT});
  const imageReadCount=commands.filter(c=>c.kind==='image.read').length;
  await page.getByRole('button',{name:'Открыть изображение: Отправленная.png',exact:true}).click();
  await page.locator('#image-full').waitFor({state:'visible'});
  assert.equal(await page.locator('#image-full').evaluate(image=>image.naturalWidth),320);
  assert.equal(commands.filter(c=>c.kind==='image.read').length,imageReadCount+1);
  if(process.env.ENKI_IMAGE_SCREENSHOT)await page.screenshot({path:process.env.ENKI_IMAGE_SCREENSHOT});
  await page.getByRole('button',{name:'Закрыть изображение',exact:true}).click();
  // Queue mutations preserve the normal composer and server-owned attachments.
  queueItems=['Для корректировки','Редактируемый запрос','Удаляемый запрос'].map((text,i)=>({id:'queue-'+i,text,state:'ready',model:{providerID:'fixture',modelID:'fixture'},attachments:i===1?[{id:'stored-image',name:'photo.png',mime:'image/png',size:123}]:[]}));
  await prompt.fill('Мой несохранённый черновик');
  await sync();await page.getByText('Редактируемый запрос',{exact:true}).waitFor();
  await page.locator('#queue .queue-item').filter({hasText:'Для корректировки'}).getByRole('button',{name:'Скорректировать сейчас',exact:true}).click();
  await page.waitForFunction(()=>!document.querySelector('#queue').textContent.includes('Для корректировки'));
  assert.equal(commands.at(-1).kind,'queue.steer');assert.equal(commands.at(-1).payload.turn,activeTurn);
  await page.locator('#queue .queue-item').filter({hasText:'Редактируемый запрос'}).getByRole('button',{name:'Вернуть на доработку'}).click();
  const queueDialog=page.getByRole('dialog',{name:'Доработка запроса'});await queueDialog.waitFor();
  assert.equal(await page.locator('#queue-edit-text').inputValue(),'Редактируемый запрос');
  assert.match(await queueDialog.textContent(),/photo.png/);
  assert.equal(await prompt.inputValue(),'Мой несохранённый черновик');
  await page.locator('#queue-edit-text').fill('Доработанный запрос');
  if(process.env.ENKI_QUEUE_EDIT_SCREENSHOT)await page.screenshot({path:process.env.ENKI_QUEUE_EDIT_SCREENSHOT});
  await queueDialog.getByRole('button',{name:'Сохранить в очередь'}).click();await queueDialog.waitFor({state:'hidden'});
  assert.equal(queueItems.find(i=>i.id==='queue-1').text,'Доработанный запрос');
  assert.equal(queueItems.find(i=>i.id==='queue-1').attachments[0].id,'stored-image');
  assert.equal(await prompt.inputValue(),'Мой несохранённый черновик');
  page.once('dialog',dialog=>dialog.accept());
  await page.locator('#queue .queue-item').filter({hasText:'Удаляемый запрос'}).getByRole('button',{name:'Удалить',exact:true}).click();
  await page.waitForFunction(()=>!document.querySelector('#queue').textContent.includes('Удаляемый запрос'));
  assert.equal(commands.at(-1).kind,'queue.remove');
  await page.locator('#queue .queue-item').filter({hasText:'Доработанный запрос'}).getByRole('button',{name:'Вернуть на доработку'}).click();await queueDialog.waitFor();
  await page.locator('#queue-edit-text').fill('Отменённая правка');
  page.once('dialog',dialog=>dialog.accept());await queueDialog.getByRole('button',{name:'Отмена',exact:true}).click();await queueDialog.waitFor({state:'hidden'});
  assert.equal(queueItems[0].text,'Доработанный запрос');assert.equal(queueItems[0].held,undefined);
  if(process.env.ENKI_QUEUE_SCREENSHOT)await page.screenshot({path:process.env.ENKI_QUEUE_SCREENSHOT});
  await prompt.fill('');queueItems=[];await sync();await page.waitForFunction(()=>!document.querySelector('#queue').textContent);
  const globe=page.getByRole('button',{name:'Сайты чата',exact:true});await globe.click({timeout:8000});
  const previewDialog=page.locator('#preview-dialog');await previewDialog.getByText('Демо-сайт').waitFor();
  const site=previewDialog.getByText('Открыть сайт ↗');assert.equal(await site.getAttribute('href'),'/preview/'+'f'.repeat(32)+'/latest/');
  assert.equal(await site.getAttribute('target'),'_blank');await previewDialog.locator('summary').click();
  assert.match(await previewDialog.getByText('ZIP').getAttribute('href'),/\/2\/@project.zip$/);
  if(process.env.ENKI_PREVIEW_SCREENSHOT)await page.screenshot({path:process.env.ENKI_PREVIEW_SCREENSHOT});
  await page.locator('#preview-close').click();
  // Timer icon and existing scheduler actions, independent of ordinary draft/queue.
  assert.equal(await page.locator('#schedule-trigger').isVisible(),false);
  const timerDraft='Обычный черновик рядом с таймерами';await prompt.fill(timerDraft);
  scheduleItems=[{id:'timer-one',title:'Проверить результат',prompt:'Начальные правила\nБез запуска модели в тесте',minutes:15,mode:'repeat',enabled:true,nextAt:Date.now()+900000,state:'ready',revision:'first',model:{providerID:'fixture',modelID:'fixture'}},
    {id:'timer-two',title:'Проверка на паузе',prompt:'Другие правила',minutes:60,mode:'once',enabled:false,nextAt:Date.now()+3600000,state:'error',detail:'Отправка ранее не подтверждена. Проверьте историю.',revision:'second'}];
  await sync();const timerTrigger=page.getByRole('button',{name:'Таймеры чата: 2',exact:true});await timerTrigger.waitFor();
  const triggerBox=await timerTrigger.boundingBox(),deviceBox=await page.locator('#connection').boundingBox();assert(triggerBox.x+triggerBox.width<=deviceBox.x && deviceBox.x-triggerBox.x-triggerBox.width<=16);
  assert.equal(await timerTrigger.evaluate(n=>document.elementFromPoint(n.getBoundingClientRect().x+22,n.getBoundingClientRect().y+22)?.closest('button')===n),true);
  if(process.env.ENKI_TIMER_HEADER_SCREENSHOT)await page.screenshot({path:process.env.ENKI_TIMER_HEADER_SCREENSHOT});await timerTrigger.click();
  const timersDialog=page.getByRole('dialog',{name:'Таймеры чата',exact:true}),timerCard=()=>page.locator('[data-schedule-id="timer-one"]');
  await timersDialog.waitFor();assert.match(await timersDialog.textContent(),/Проверка на паузе/);
  assert.equal(await timersDialog.evaluate(n=>n.scrollWidth<=n.clientWidth),true);
  if(process.env.ENKI_TIMERS_SCREENSHOT)await page.screenshot({path:process.env.ENKI_TIMERS_SCREENSHOT});
  await timerCard().getByRole('button',{name:'Изменить',exact:true}).click();await page.locator('#schedule-form').waitFor({state:'visible'});
  assert.equal(await page.locator('#schedule-prompt').inputValue(),scheduleItems[0].prompt);
  await page.locator('#schedule-prompt').fill('Новые правила\nСохранить порядок проверок');
  const timerSave=page.locator('#schedule-save'),saveBox=await timerSave.boundingBox();assert(saveBox.y+saveBox.height<=650,'timer save stays visible at 320px');
  if(process.env.ENKI_TIMER_EDIT_SCREENSHOT)await page.screenshot({path:process.env.ENKI_TIMER_EDIT_SCREENSHOT});
  await page.emulateMedia({colorScheme:'light'});if(process.env.ENKI_TIMER_LIGHT_SCREENSHOT)await page.screenshot({path:process.env.ENKI_TIMER_LIGHT_SCREENSHOT});await page.emulateMedia({colorScheme:'dark'});
  for(const width of [320,768,1280,1920]){await page.setViewportSize({width,height:650});assert.equal(await timersDialog.evaluate(n=>n.scrollWidth<=n.clientWidth),true);}
  await page.setViewportSize({width:320,height:650});await page.evaluate(()=>document.documentElement.style.fontSize='200%');assert.equal(await timersDialog.evaluate(n=>n.scrollWidth<=n.clientWidth),true);await page.evaluate(()=>document.documentElement.style.fontSize='');
  const nextAt=scheduleItems[0].nextAt;await timerSave.click();await page.locator('#schedule-form').waitFor({state:'hidden'});
  assert.deepEqual(commands.at(-1).payload.patch,{prompt:'Новые правила\nСохранить порядок проверок'});assert.equal(scheduleItems[0].nextAt,nextAt);assert.equal(await prompt.inputValue(),timerDraft);
  await timerCard().getByRole('button',{name:'Приостановить',exact:true}).click();await page.waitForFunction(()=>!document.querySelector('[data-schedule-id="timer-one"]').textContent.includes('Приостановить'));
  assert.equal(scheduleItems[0].enabled,false);
  await timerCard().getByRole('button',{name:'Изменить',exact:true}).click();await page.locator('#schedule-form').waitFor({state:'visible'});
  await page.locator('#schedule-minutes').fill('25');await page.locator('#schedule-mode').selectOption('once');
  const futureAt=await page.evaluate(async()=>(await import('/remote-schedules.js')).timeInput(Date.now()+3600000));await page.locator('#schedule-exact summary').click();await page.locator('#schedule-at').fill(futureAt);
  await timerSave.click();await page.locator('#schedule-form').waitFor({state:'hidden'});assert.equal(scheduleItems[0].enabled,false);assert.equal(scheduleItems[0].minutes,25);assert.equal(scheduleItems[0].mode,'once');assert.equal(typeof commands.at(-1).payload.patch.runAt,'number');
  await timerCard().getByRole('button',{name:'Изменить',exact:true}).click();await page.locator('#schedule-form').waitFor({state:'visible'});await page.locator('#schedule-prompt').fill('Несохранённые правила');
  scheduleItems[0].revision+='-desktop';scheduleItems[0].prompt='Правила с компьютера';await sync();await page.waitForFunction(()=>document.querySelector('#schedule-save').disabled);assert.equal(await timerSave.isDisabled(),true);assert.equal(await page.locator('#schedule-prompt').inputValue(),'Несохранённые правила');
  page.once('dialog',d=>d.accept());await page.locator('#schedule-cancel').click();await page.locator('#schedule-form').waitFor({state:'hidden'});
  await timerCard().getByRole('button',{name:'Изменить',exact:true}).click();await page.locator('#schedule-form').waitFor({state:'visible'});assert.equal(await page.locator('#schedule-prompt').inputValue(),'Правила с компьютера');await page.locator('#schedule-prompt').fill('Сохранить при разрыве связи');
  offline=true;await sync();await page.waitForFunction(()=>document.querySelector('#schedule-save').disabled);assert.equal(await page.locator('#schedule-prompt').inputValue(),'Сохранить при разрыве связи');
  offline=false;await sync();await page.waitForFunction(()=>!document.querySelector('#schedule-save').disabled);assert.doesNotMatch(await page.locator('#schedules-status').textContent(),/Нет свежих/);
  page.once('dialog',d=>d.accept());await page.locator('#schedule-cancel').click();await page.locator('#schedule-form').waitFor({state:'hidden'});
  const timerTwo=page.locator('[data-schedule-id="timer-two"]');page.once('dialog',d=>d.dismiss());await timerTwo.getByRole('button',{name:'Возобновить',exact:true}).click();assert.equal(scheduleItems[1].enabled,false);
  page.once('dialog',d=>d.accept());await timerTwo.getByRole('button',{name:'Возобновить',exact:true}).click();await timerTwo.getByRole('button',{name:'Приостановить',exact:true}).waitFor();assert.equal(scheduleItems[1].enabled,true);
  page.once('dialog',d=>d.dismiss());await timerCard().getByRole('button',{name:'Удалить',exact:true}).click();assert.equal(scheduleItems.length,2);
  page.once('dialog',d=>d.accept());await timerCard().getByRole('button',{name:'Удалить',exact:true}).click();await page.waitForFunction(()=>document.querySelectorAll('.schedule-card').length===1);
  page.once('dialog',d=>d.accept());await timerTwo.getByRole('button',{name:'Удалить',exact:true}).click();await page.locator('#schedule-trigger').waitFor({state:'hidden'});assert.equal(scheduleItems.length,0);assert.equal(await prompt.inputValue(),timerDraft);
  scheduleItems=[{id:'orphan',title:'Таймер со старой папкой',prompt:'Правила доступны для копирования',minutes:10,mode:'repeat',enabled:false,state:'error',revision:'orphan',directoryMismatch:true}];
  await sync();const orphanCard=page.locator('[data-schedule-id="orphan"]');await orphanCard.getByRole('button',{name:'Правила',exact:true}).click();await page.locator('#schedule-form').waitFor({state:'visible'});
  assert.equal(await timerSave.isDisabled(),true);assert.equal(await page.locator('#schedule-prompt').evaluate(n=>n.readOnly),true);await page.locator('#schedule-cancel').click();
  page.once('dialog',d=>d.accept());await orphanCard.getByRole('button',{name:'Удалить',exact:true}).click();await page.locator('#schedule-trigger').waitFor({state:'hidden'});assert.equal(await prompt.inputValue(),timerDraft);
  await page.getByRole('button',{name:'Закрыть таймеры',exact:true}).click();await prompt.fill('');
  for (const width of [320,390,768,1280,1920]) {
    await page.setViewportSize({width,height:720}); assert.equal((await body()).width,width);
    assert(await page.locator('#messages').evaluate(n=>n.clientHeight>200));
  }
  await page.setViewportSize({width:320,height:720});
  backlog = Array.from({length:60},(_,i)=>({info:{id:`id-${i}`,role:'assistant'},parts:[{type:'text',text:`Запись ${i} `+'Пример '.repeat(24)}]}));
  await sync(); await page.locator('[data-key="id-59"]').waitFor();
  await page.locator('#messages').evaluate(n=>n.scrollTop=430);
  preview = 'Ещё один фрагмент ответа'; await sync(); await page.getByText(preview).waitFor();
  assert.equal(await page.locator('#messages').evaluate(n=>n.scrollTop),430);
  await page.locator('#jump').click();
  assert(await page.locator('#messages').evaluate(n=>n.scrollHeight-n.scrollTop-n.clientHeight<2));
  await primary.click(); await page.getByText('Компьютер принял команду',{exact:true}).waitFor(); assert.equal(commands.at(-1).kind,'stop');
  // Opt-in local audio/vibration: no initial-history pings or per-tool sounds.
  await openMenu();await nav.getByRole('button',{name:'Звук и вибрация',exact:true}).click();
  const signalsDialog=page.getByRole('dialog',{name:'Звук и вибрация',exact:true});await signalsDialog.waitFor();
  assert.equal(await page.locator('#signal-sound').isChecked(),false);
  await page.locator('#signal-sound').check();await page.locator('#signal-vibration').check();
  await page.getByRole('button',{name:'Проверить сигналы',exact:true}).click();
  assert.deepEqual(await page.evaluate(()=>window.signalNotes),[523,784]);
  assert.deepEqual(await page.evaluate(()=>window.signalVibrations),[[30,40,30]]);
  assert.equal(await signalsDialog.evaluate(n=>n.scrollWidth<=n.clientWidth),true);
  if(process.env.ENKI_SIGNALS_SCREENSHOT)await page.screenshot({path:process.env.ENKI_SIGNALS_SCREENSHOT});
  await page.emulateMedia({colorScheme:'light'});
  if(process.env.ENKI_SIGNALS_LIGHT_SCREENSHOT)await page.screenshot({path:process.env.ENKI_SIGNALS_LIGHT_SCREENSHOT});
  await page.emulateMedia({colorScheme:'dark'});
  await page.getByRole('button',{name:'Закрыть сигналы',exact:true}).click();
  const signalReply=(id,text,error)=>({info:{id,role:'assistant',finish:'stop',time:{created:Date.now(),completed:Date.now()},...(error?{error:{name:'ProviderError',message:error}}:{})},parts:[{type:'text',text}]});
  await page.waitForTimeout(1600); // exercise the actual anti-burst cooldown
  backlog=[signalReply('signal-complete','Ответ завершён для сигнала')];await sync();
  await page.waitForFunction(()=>window.signalNotes.length===4);assert.equal(await page.evaluate(()=>window.signalVibrations.length),2);
  await page.waitForTimeout(1600);
  backlog[0].parts[0].text='Повторный снимок того же ответа';await sync();await page.getByText('Повторный снимок того же ответа',{exact:true}).waitFor();
  assert.equal(await page.evaluate(()=>window.signalNotes.length),4);
  questions=[{id:'signal-question',sessionID:'created',questions:[{question:'Тест сигнала вопроса',custom:true}]}];await sync();
  await page.waitForFunction(()=>window.signalNotes.length===7);assert.equal(await page.evaluate(()=>window.signalVibrations.length),3);
  await page.waitForTimeout(1600);
  backlog.push(signalReply('signal-error','Ошибка ответа для сигнала','Тестовая ошибка уведомления'));await sync();
  await page.waitForFunction(()=>window.signalNotes.length===9);assert.equal(await page.evaluate(()=>window.signalVibrations.length),4);
  questions=[];await sync();
  await page.getByRole('button',{name:'Надиктовать',exact:true}).click();await page.getByRole('button',{name:'Завершить запись',exact:true}).waitFor();
  await page.waitForTimeout(1600);
  backlog.push(signalReply('signal-during-mic','Ответ во время диктовки'));await sync();await page.getByText('Ответ во время диктовки',{exact:true}).waitFor();
  assert.equal(await page.evaluate(()=>window.signalNotes.length),9);assert.equal(await page.evaluate(()=>window.signalVibrations.length),4);
  const voiceFinal=page.waitForRequest('**/api/remote/asr');await page.getByRole('button',{name:'Завершить запись',exact:true}).click();await voiceFinal;await finishFixtureAudio();
  await page.waitForFunction(()=>document.querySelector('#prompt').value==='Распознанный текст');await prompt.fill('');
  // Real browser-rendered waveform, independent of the mocked hardware path.
  const tone=await page.evaluate(async()=>{const {playTone}=await import('/remote-signals.js');const context=new OfflineAudioContext(1,22050,44100);playTone(context,'complete');const rendered=await context.startRendering();let peak=0,energy=0,finite=true;for(const n of rendered.getChannelData(0)){peak=Math.max(peak,Math.abs(n));energy+=n*n;finite=finite&&Number.isFinite(n);}return {peak,energy,finite};});
  assert(tone.finite && tone.peak>.01 && tone.peak<.1 && tone.energy>0,'actual Web Audio tones must have finite, non-zero, bounded amplitude');
  offline = true;
  await sync();
  await page.locator('#connection[aria-label="Панель Enki: Нет связи с Hub"]').waitFor();
  assert.equal(await primary.isDisabled(), true);
  assert.match(await page.locator('#snapshot-status').textContent(), /Нет связи с компьютером.*сохранённые данные/);
  await openMenu(); await nav.getByRole('button',{name:'Обновить приложение'}).click();
  await page.getByText('Не удалось связаться с Hub. Приложение не обновлено.').waitFor();
  assert.deepEqual(errors, []);
  // A real Web Audio graph/MediaRecorder on synthetic sound, not a physical mic.
  offline=false;preview='';previewDetails=[];backlog=[];
  const audioPage=await browser.newPage({viewport:{width:320,height:650},serviceWorkers:'block'});
  audioPage.setDefaultTimeout(10000);
  await audioPage.addInitScript(()=>{Object.defineProperty(navigator,'mediaDevices',{value:{getUserMedia:async()=>{
    const context=new AudioContext();await context.resume();const oscillator=context.createOscillator(),gain=context.createGain(),destination=context.createMediaStreamDestination();
    oscillator.frequency.value=220;gain.gain.value=.12;oscillator.connect(gain);gain.connect(destination);oscillator.start();window.syntheticContext=context;window.syntheticOscillator=oscillator;
    return destination.stream;
  }}});});
  await audioPage.goto(`http://127.0.0.1:${server.address().port}/remote`);
  await audioPage.locator('#session-picker').click();
  await audioPage.getByRole('dialog',{name:'Проекты и чаты'}).getByRole('button',{name:/Чат А/}).click();
  await audioPage.getByRole('button',{name:'Надиктовать'}).click();
  await audioPage.getByText('Предварительная фраза',{exact:true}).waitFor();
  assert.notEqual(await audioPage.locator('#dictation-wave').getAttribute('d'),'M0 12 L320 12');
  const finalAudio=audioPage.waitForRequest('**/api/remote/asr');
  await audioPage.getByRole('button',{name:'Завершить запись'}).click();await finalAudio;
  await finishFixtureAudio();
  await audioPage.waitForFunction(()=>document.querySelector('#prompt').value==='Распознанный текст');
  await audioPage.evaluate(()=>{window.syntheticOscillator.stop();return window.syntheticContext.close();});await audioPage.close();
  console.log('Remote UI: projects, scoped history/drafts/ASR, confirmed empty chat, 320px light/dark, offline');
} finally {
  answerDictation?.();
  await browser?.close();
  await new Promise(resolve => server.close(resolve));
}
