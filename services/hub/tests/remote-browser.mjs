// Isolated UI acceptance. Run with a Playwright 1.x installation and Chromium:
// ENKI_PLAYWRIGHT=/absolute/path/to/playwright node services/hub/tests/remote-browser.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';

const { chromium } = createRequire(import.meta.url)(process.env.ENKI_PLAYWRIGHT || 'playwright');
const assets = new Map([['/remote', ['remote.html', 'text/html']], ['/remote.css', ['remote.css', 'text/css']],
  ['/remote.js', ['remote.js', 'text/javascript']], ['/remote-sync.js', ['remote-sync.js', 'text/javascript']]]);
const now = Date.now();
const chat = (id, title, directory) => ({ id, title, directory, time: { updated: now } });
const device = (id, name, sessions) => ({ id, name, online: true, updated: now, overview: { version: 'fixture-version', sessions,
  projects: [...new Set(sessions.map(s => s.directory))], settings: { defaultPolicy: 'ask' },
  statuses: {}, providers: { connected: ['fixture'], all: [{ id: 'fixture', models: { fixture: { name: 'Fixture' } } }] } } });
const devices = [device('desktop-a', 'Ноутбук', [chat('shared', 'Чат А', '/workspace/Альфа'), chat('second', 'Чат Б', '/workspace/Бета')]),
  device('desktop-b', 'Компьютер', [chat('shared', 'Чат В', 'C:\\projects\\Гамма')])];
const commands = [];
let offline = false, preview = '', backlog = [], questions = [];
let answerDictation;
const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (assets.has(url.pathname)) {
    const [file, type] = assets.get(url.pathname);
    res.writeHead(200, { 'Content-Type': type }); res.end(await readFile(new URL('../' + file, import.meta.url))); return;
  }
  const json = (data, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
  if (url.pathname === '/api/remote/overview') return offline ? json({ error: 'fixture offline' }, 503) : json({ devices });
  if (url.pathname === '/api/remote/watch') return json({});
  if (url.pathname === '/api/remote/session') {
    const id = url.searchParams.get('session'), deviceId = url.searchParams.get('device');
    const fixture = devices.find(d => d.id === deviceId)?.overview.sessions.find(s => s.id === id);
    return json({ detail: fixture && { session: id, questions, preview:{turn:'active',canSteer:true,text:preview,tools:preview ? ['read'] : []}, messages: [...backlog,{ info: { role: 'assistant' }, parts: [{ type: 'text', text: 'История: ' + fixture.title }] }] }, updated: Date.now() });
  }
  if (url.pathname === '/api/remote/asr') {
    for await (const _chunk of req) { /* discard fixture audio */ }
    return new Promise(resolve => { answerDictation = () => { answerDictation = undefined; json({ text: 'Распознанный текст' }); resolve(); }; });
  }
  if (url.pathname === '/api/remote/command' && req.method === 'POST') {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const command = JSON.parse(raw); commands.push(command);
    const target = devices.find(d => d.id === command.device);
    if (command.kind === 'session.create') target.overview.sessions.push(chat('created', 'Новый тестовый чат', command.payload.directory));
    return json({ id: command.id, state: 'queued' });
  }
  if (url.pathname === '/api/remote/command') return json({ state: 'done', result: { session: { id: 'created' } } });
  json({ error: 'not found' }, 404);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
let browser;
try {
  browser = await chromium.launch({ executablePath: process.env.ENKI_CHROMIUM });
  const page = await browser.newPage({ viewport: { width: 320, height: 650 }, colorScheme: 'light', serviceWorkers: 'block' });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }) } });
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
  await page.getByText('Hub на связи', { exact: true }).waitFor();
  const nav = page.getByRole('navigation');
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
  assert.equal(await page.locator('#session-status').textContent(), 'Нет активной задачи');
  assert.equal(await page.locator('#refresh-button').evaluate(node => getComputedStyle(node).animationName), 'none');
  assert.match(await page.locator('#snapshot-status').textContent(), /Данные компьютера:.*fixture-version/);
  const prompt = page.getByRole('textbox', { name: 'Сообщение', exact: true });
  await prompt.fill('Черновик ноутбука');
  await page.getByRole('button', { name: 'Надиктовать' }).click();
  const asrRequest = page.waitForRequest('**/api/remote/asr');
  await page.getByRole('button', { name: 'Завершить запись' }).click();
  await asrRequest;
  await page.getByRole('combobox', { name: 'Компьютер', exact: true }).selectOption('desktop-b');
  await dialog.getByRole('button', { name: /Чат В/ }).click();
  await page.getByText('История: Чат В').waitFor();
  assert.equal(await prompt.inputValue(), '');
  answerDictation();
  await page.getByText('Диктовка сохранена в черновике исходного чата.').waitFor();
  assert.equal(await prompt.inputValue(), '');
  assert.equal(commands.length, 0);
  assert.equal(await page.getByText('История: Чат А').count(), 0);
  await prompt.fill('Другой черновик');
  await page.getByRole('combobox', { name: 'Компьютер', exact: true }).selectOption('desktop-a');
  await dialog.getByRole('button', { name: /Чат А/ }).click();
  assert.equal(await prompt.inputValue(), 'Черновик ноутбука Распознанный текст');
  // Isolated owner question: the submit must actually be in the form.
  questions=[{id:'question-1',questions:[{question:'Выберите вариант',options:[{label:'Первый'},{label:'Второй'}],custom:true}]}];
  await page.locator('#refresh-button').click();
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
  questions=[{id:'question-2',questions:[{question:'Дополните ответ',options:[],custom:true},{question:'Отметьте пункты',multiple:true,options:[{label:'Альфа'},{label:'Бета'}],custom:false}]}];
  commands.length=0;await page.locator('#refresh-button').click();
  await page.getByText('Дополните ответ').waitFor();
  await page.getByPlaceholder('Ваш ответ').fill('Проверка');
  await page.getByLabel('Альфа').check();await page.getByLabel('Бета').check();
  await page.getByRole('button',{name:'Ответить',exact:true}).click();
  await page.waitForFunction(()=>document.querySelector('#toast')?.textContent==='Компьютер принял команду');
  assert.equal(commands.length,1);assert.deepEqual(commands[0].payload,{id:'question-2',answers:[['Проверка'],['Альфа','Бета']]});
  questions=[];commands.length=0;await page.locator('#refresh-button').click();
  await nav.getByRole('button', { name: 'Новый чат' }).click();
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
  const id = 'created';
  devices[0].overview.capabilities = { liveChat:true };
  devices[0].overview.statuses[id] = {type:'busy'};
  const sync = () => page.locator('#refresh-button').click();
  preview = '**Проверяю** `файл` <img src=x>';
  await sync(); await page.locator('#messages strong').getByText('Проверяю').waitFor();
  assert.equal(await page.locator('#messages img').count(),0);
  await page.evaluate(()=>window.firstRow=document.querySelector('#messages article'));
  preview = 'Продолжаю проверку'; await sync(); await page.getByText(preview).waitFor();
  assert(await page.evaluate(()=>window.firstRow===document.querySelector('#messages article')));
  await page.locator('#steer').click(); await prompt.fill('Уточнение');
  await page.locator('.send-button').click(); await page.waitForFunction(()=>!document.querySelector('#prompt').value);
  assert.equal(commands.at(-1).payload.steerText,'Уточнение'); assert.equal(commands.at(-1).session,id); assert.equal(commands.at(-1).payload.turn,'active');
  await prompt.fill('Потом'); await page.locator('.send-button').click(); await page.waitForFunction(()=>!document.querySelector('#prompt').value);
  assert.equal(commands.at(-1).payload.queueText,'Потом');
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
  await page.locator('.stop-button').click(); await page.waitForTimeout(500); assert.equal(commands.at(-1).kind,'stop');
  offline = true;
  await page.getByRole('button', { name: 'Обновить сейчас' }).click();
  await page.getByText('Нет связи с Hub', { exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Отправить' }).isDisabled(), true);
  assert.match(await page.locator('#snapshot-status').textContent(), /Нет связи с компьютером.*сохранённые данные/);
  assert.deepEqual(errors, []);
  console.log('Remote UI: projects, scoped history/drafts/ASR, confirmed empty chat, 320px light/dark, offline');
} finally {
  answerDictation?.();
  await browser?.close();
  await new Promise(resolve => server.close(resolve));
}
