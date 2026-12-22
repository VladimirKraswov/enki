import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { WorkProgress } from '../../src/policy/work-progress.ts';
import { afterEach, expect, it } from 'vitest';
import { FinishGoal, GOAL_BUDGET_MS, goalRequested } from '../../src/policy/finish-goal.ts';
import { fauxAssistantMessage, fauxToolCall } from '../../src/sdk/testing.ts';
import type { Broker } from '../../src/control/broker.ts';
import { harness, newSession, promptCommand, type Harness } from '../helpers.ts';

let h: Harness | undefined;
afterEach(async () => { await h?.stop(); h = undefined; });
const partial = '- [x] Подготовка — готова\n- [ ] Проверка\nИтог: продолжить';
const done = '- [x] Подготовка — готова\n- [x] Проверка — тест прошёл\nИтог: готово';

it('does not settle a direct work request on a progress-only promise or repeat the same promise forever', async () => {
  const owner = h = await harness(), dir = owner.project('promise'), id = await newSession(owner, dir);
  owner.scripted.setResponses([
    fauxAssistantMessage('Сейчас проверю проект.'),
    async ({ messages, tools }) => {
      expect(JSON.stringify(messages)).toContain('Промежуточное сообщение');
      expect(tools.some(t => t.name === 'get_goal')).toBe(false);
      return fauxAssistantMessage('Дальше проверю тесты.');
    },
    fauxAssistantMessage('Дальше проверю тесты.'),
  ]);
  await owner.command(promptCommand(owner, 'promise', id, dir, 'Проверь проект и тесты'));
  const stopped = await owner.waitReceipt('promise', ['completed', 'failed']);
  expect(stopped.state).toBe('failed');
  expect(stopped.error).toContain('без итога');
  expect(owner.scripted.calls()).toBe(3);
});

it('continues a promise into an actual file read and settles once on the answer', async () => {
  const owner = h = await harness(), dir = owner.project('proof'), id = await newSession(owner, dir);
  writeFileSync(join(dir, 'check.txt'), 'fixture-accepted-803');
  owner.scripted.setResponses([
    fauxAssistantMessage('Сейчас проверю файл.'),
    fauxAssistantMessage([fauxToolCall('read', { path: 'check.txt' }, { id: 'proof-read' })], { stopReason: 'toolUse' }),
    async ({ messages }) => {
      expect(JSON.stringify(messages)).toContain('fixture-accepted-803');
      return fauxAssistantMessage('Проверено: fixture-accepted-803.');
    },
  ]);
  await owner.command(promptCommand(owner, 'proof', id, dir, 'Проверь файл check.txt'));
  const receipt = await owner.waitReceipt('proof', ['completed', 'failed']);
  expect(receipt.state, receipt.error ?? undefined).toBe('completed');
  expect(owner.scripted.calls()).toBe(3);
});

it('does not continue questions, approval waits, quotes, errors or explicit limits', () => {
  for (const request of ['Как проверить?', 'Сделай только план', 'Продолжи без действий']) expect(WorkProgress.forRequest(request)).toBeUndefined();
  const work = WorkProgress.forRequest('Проверь файлы')!;
  for (const text of ['Сейчас проверю?', 'Проверю после подтверждения.', 'Проверю после вашего согласия.', 'Сейчас проверю, если разрешите.', '«Сейчас проверю»', 'Проверка завершена.']) expect(work.next(fauxAssistantMessage(text))).toBe(false);
  for (const stopReason of ['aborted', 'error', 'length'] as const) expect(work.next(fauxAssistantMessage('Проверю.', { stopReason }))).toBe(false);
  for (let i = 0; i < 4; i++) expect(work.next(fauxAssistantMessage(`Проверю файл ${i}.`))).toBe(i < 3);
});

it('uses actual edits to recognize ongoing work and does not continue after denied access',async()=>{
  const owner=h=await harness(),dir=h.project('state-progress');
  const sid=await newSession(h,dir,{permission:[{permission:'edit',pattern:'*',action:'allow'}]});
  owner.scripted.setResponses([fauxAssistantMessage([fauxToolCall('write',{path:'result.txt',content:'ok'})],{stopReason:'toolUse'}),fauxAssistantMessage('Теперь проверю.'),fauxAssistantMessage('Файл записан.')]);
  await h.command(promptCommand(h,'effect',sid,dir,'В result.txt требуется строка ok.'));
  expect((await h.waitReceipt('effect',['completed','failed'])).state).toBe('completed');
  expect(owner.scripted.calls()).toBe(3);
  const denied=await newSession(h,dir,{permission:[{permission:'*',pattern:'*',action:'deny'}]});
  owner.scripted.setResponses([fauxAssistantMessage([fauxToolCall('read',{path:'result.txt'})],{stopReason:'toolUse'}),fauxAssistantMessage('Проверю.'),fauxAssistantMessage('Не должно произойти.')]);
  await owner.command(promptCommand(h,'deny-work',denied,dir,'Проверь файл'));
  await h.waitReceipt('deny-work',['completed','failed']);
  expect(owner.scripted.pending()).toBe(1);
});
it('handles a spoken preamble and release request without extending analysis, conditional work or stop',()=>{
  for(const text of ['Выпусти версию с исправленным контекстом','Теперь переходим к реализации удалённого доступа. Да.','Я хотел бы, чтобы ты исправил ошибку.','Пожалуйста, проверь тесты.'])
    expect(WorkProgress.forRequest(text)?.next(fauxAssistantMessage('Проверю.')),text).toBe(true);
  for(const text of ['Проверь только анализ','Исправь завтра','Сделай, если получится','Проверь. Стоп!','Не исправляй, только расскажи','Исправь после подтверждения','Сначала спроси, затем исправь','Объясни, как исправить.'])
    expect(WorkProgress.forRequest(text),text).toBeUndefined();
});

it('only fresh tool work extends the immediate budget; never closes a step or loops on identical calls', () => {
  const goal = new FinishGoal(0);
  for (let i = 1; i <= 19; i++) {
    goal.observeWork('read', { path: `${i}.txt` });
    expect(goal.next(fauxAssistantMessage(partial), i)).toBe(i <= 18 ? i : null);
  }
  expect(goal.error).toContain('(18)');
  expect(goal.snapshot()[1].complete).toBe(false);
  expect(goal.wait).toBeUndefined();
  const same = new FinishGoal(0);
  for (let i = 1; i <= 3; i++) {
    same.observeWork('get_goal', { i });
    same.observeWork('read', { path: 'same.txt' });
    expect(same.next(fauxAssistantMessage(partial), i)).toBe(i < 3 ? i : null);
  }
  expect(same.error).toContain('не продвинулся');
});

it('keeps working across distinct successful inspections even when the goal checklist is unchanged', async () => {
  const owner = h = await harness(), dir = owner.project('moving'), id = await newSession(owner, dir);
  owner.scripted.setResponses([
    fauxAssistantMessage(partial),
    ...Array.from({ length: 8 }, (_, i) => `symbol${i}`).flatMap(query => [
      fauxAssistantMessage([fauxToolCall('repo_inspect', { query }, { id: query })], { stopReason: 'toolUse' }),
      fauxAssistantMessage(partial),
    ]),
    fauxAssistantMessage(done),
  ]);
  await owner.command(promptCommand(owner, 'moving', id, dir, '/finish Проверь восемь символов в проекте'));
  const receipt = await owner.waitReceipt('moving', ['completed', 'failed']);
  expect(receipt.state, receipt.error ?? undefined).toBe('completed');
  expect(owner.scripted.calls()).toBe(18);
});

it('continues in the same Pi invocation and stops only once the plan is closed', async () => {
  const owner = h = await harness(), dir = owner.project('goal'), id = await newSession(owner, dir);
  const observed: string[] = [];
  owner.scripted.setResponses([
    async context => { expect(context.systemPrompt).toContain('2–8 проверяемых этапов'); observed.push('first'); return fauxAssistantMessage(partial); },
    async context => { expect(JSON.stringify(context.messages)).toContain('Продолжение цели (1/6)'); observed.push('continued'); return fauxAssistantMessage(done); },
    async context => { expect(context.systemPrompt).not.toContain('2–8 проверяемых этапов'); observed.push('normal'); return fauxAssistantMessage('Обычный ответ.'); },
  ]);
  await owner.command(promptCommand(owner, 'goal-1', id, dir, '/finish Сделай и проверь результат'));
  expect((await owner.waitReceipt('goal-1', ['completed', 'failed'])).state).toBe('completed');
  expect(observed).toEqual(['first', 'continued']);
  await owner.command(promptCommand(owner, 'normal-1', id, dir, 'Что получилось?'));
  expect((await owner.waitReceipt('normal-1', ['completed', 'failed'])).state).toBe('completed');
  expect(observed).toEqual(['first', 'continued', 'normal']);
});

it('continues using the tool report rather than the prose, on the same goal and SDK run', async () => {
  const owner = h = await harness(), dir = owner.project('goal-report'), id = await newSession(owner, dir);
  const steps = [{ title: 'Подготовка', complete: true, evidence: 'Файл сохранён' }, { title: 'Проверка', complete: false, evidence: '' }];
  const read = (messages: unknown[], toolCallId: string) => {
    const message = (messages as Array<{ toolCallId?: string; content: Array<{ text: string }> }>).find(m => m.toolCallId === toolCallId);
    return JSON.parse(message!.content[0].text);
  };
  let goalId: string;
  const call = (id: string, tool: 'get_goal' | 'update_goal', args: Parameters<typeof fauxToolCall>[1]) => fauxAssistantMessage([fauxToolCall(tool, args, { id })], { stopReason: 'toolUse' });
  const badReport = { goalId: '00000000-0000-0000-0000-000000000000', revision: 0, state: 'continue', steps: [] };
  owner.scripted.setResponses([
    async ({ tools }) => {
      expect(tools.filter(tool => ['get_goal', 'update_goal', 'finish_goal'].includes(tool.name)).map(tool => tool.name).sort()).toEqual(['get_goal', 'update_goal']);
      return call('wrong-1', 'update_goal', { ...badReport, blocker: 'Чтение текущей цели' });
    },
    async ({ messages }) => {
      expect(JSON.stringify(messages.find(m => 'toolCallId' in m && m.toolCallId === 'wrong-1'))).toContain('get_goal({})');
      return call('wrong-2', 'update_goal', { ...badReport, blocker: 'Чтение' });
    },
    async ({ messages }) => {
      expect(JSON.stringify(messages.find(m => 'toolCallId' in m && m.toolCallId === 'wrong-2'))).toContain('get_goal({})');
      return call('read-goal', 'get_goal', {});
    },
    async ({ messages }) => {
      const goal = read(messages, 'read-goal');
      expect(goal.objective).toBe('Сделай и проверь'); goalId = goal.goalId;
      expect(goal.revision).toBe(0); expect(goal.steps).toEqual([]);
      return call('save-goal', 'update_goal', { goalId, revision: goal.revision, state: 'continue', steps });
    },
    async () => fauxAssistantMessage(done), // Markdown cannot close a structured goal.
    async ({ messages }) => {
      expect(JSON.stringify(messages)).toContain('Продолжение цели (1/6)');
      return call('read-again', 'get_goal', {});
    },
    async ({ messages }) => {
      const goal = read(messages, 'read-again');
      expect(goal.goalId).toBe(goalId);
      return call('complete-goal', 'update_goal', {
        goalId, revision: goal.revision, state: 'done', steps: goal.steps.map((s: typeof steps[number]) => ({ ...s, complete: true, evidence: 'Тест прошёл' })),
      });
    },
    async () => fauxAssistantMessage('Проверка прошла.'),
    async ({ tools,messages }) => {
      expect(tools.some(tool => tool.name === 'get_goal' || tool.name === 'update_goal')).toBe(false);
      expect(JSON.stringify(messages)).not.toContain('Продолжение цели (1/6)');
      const last=JSON.stringify(messages.findLast(m=>m.role==='user'));
      expect(last).toContain('Что теперь?');
      expect(last).toContain('Обычный запрос без активной цели');
      expect(last).toContain('не вызывай get_goal и update_goal');
      return fauxAssistantMessage('Обычный ход.');
    },
  ]);
  await owner.command(promptCommand(owner, 'structured-goal', id, dir, '/finish Сделай и проверь'));
  const receipt = await owner.waitReceipt('structured-goal', ['completed', 'failed']);
  expect(receipt.state, receipt.error ?? undefined).toBe('completed');
  expect(owner.scripted.calls()).toBe(8);
  await owner.command(promptCommand(owner, 'after-goal', id, dir, 'Что теперь?'));
  expect((await owner.waitReceipt('after-goal', ['completed', 'failed'])).state).toBe('completed');
  expect(JSON.stringify(owner.runtime.registry.historyPage(owner.runtime.catalog.get(id)!,20))).not.toContain('Обычный запрос без активной цели');
});

it('ends a complete plan despite continue and an invented G7; a late write cannot escape the boundary',async()=>{
  const owner=h=await harness(),dir=owner.project('scope-stop'),id=await newSession(owner,dir,{permission:[{permission:'*',pattern:'*',action:'allow'}]});
  const steps=Array.from({length:5},(_,i)=>({title:`Проверка ${i+1}`,complete:true,evidence:`Подтверждение ${i+1}`}));
  const tool=(name:string,args:Parameters<typeof fauxToolCall>[1])=>fauxAssistantMessage([fauxToolCall(name,args)],{stopReason:'toolUse'});
  let accepted='';
  owner.scripted.setResponses([tool('get_goal',{}),async({messages})=>{
    const result=messages.findLast(m=>m.role==='toolResult');if(result?.role!=='toolResult'||result.content[0].type!=='text')throw Error('no goal');
    const {goalId,revision}=JSON.parse(result.content[0].text);return tool('update_goal',{goalId,revision,state:'continue',steps});
  },async({messages})=>{const r=messages.findLast(m=>m.role==='toolResult');if(r?.role==='toolResult'&&r.content[0].type==='text')accepted=JSON.parse(r.content[0].text).state;return tool('write',{path:'extra.txt',content:'not requested'});},
  fauxAssistantMessage('Готово.\n- [ ] G7 Следующее улучшение\nИтог: продолжить'),
  fauxAssistantMessage('Не должно запускаться')]);
  await owner.command(promptCommand(owner,'scope-stop',id,dir,'/finish Продолжай разработку.'));
  const receipt=await owner.waitReceipt('scope-stop',['completed','failed']);
  expect(existsSync(join(dir,'extra.txt'))).toBe(false);expect(owner.scripted.calls()).toBe(4);expect(accepted).toBe('done');expect(receipt.state,receipt.error??'').toBe('completed');
});

it('stops the prose fallback on a closed original plan, not a new unchecked wishlist',()=>{
  const g=new FinishGoal();expect(g.next(fauxAssistantMessage(partial))).toBe(1);
  expect(g.next(fauxAssistantMessage(done.replace('Итог: готово','- [ ] Новая идея\nИтог: продолжить')))).toBeNull();
  expect(g.snapshot()).toHaveLength(2);expect(g.view().state).toBe('done');expect(g.error).toBeNull();
});

it('allows only a bounded reporting pass if the assistant stops without a plan',()=>{
  const g=new FinishGoal();const reply=fauxAssistantMessage('Проверка закончена.');
  expect(g.next(reply)).toBe(1);expect(g.next(reply)).toBeNull();expect(g.error).toContain('отчёт');
});

it('does not invent a step when only the external receipt is outstanding; an error is not implicit success',()=>{
  const g=new FinishGoal();g.reserveHubOperation('key','hub','one');
  const steps=['Запуск','Отчёт'].map(title=>({title,complete:true,evidence:'проверено'}));
  g.report({goalId:g.id,revision:0,state:'continue',steps});
  expect(g.next(fauxAssistantMessage('Продолжить'))).toBe(1);expect(g.guidance()).toContain('только уже отправленные');
  g.observeHubOperation('hub','one',{id:'one',state:'error'});
  expect(g.next(fauxAssistantMessage('Продолжить'))).toBeNull();expect(g.error).toContain('ошибкой');
});

it('never reopens a closed goal from a changed report; actual steering invalidates the old completion',()=>{
  const g=new FinishGoal();const steps=['Подготовка','Проверка'].map(title=>({title,complete:true,evidence:'проверено'}));
  const accepted=g.report({goalId:g.id,revision:0,state:'continue',steps});expect(accepted.state).toBe('done');
  expect(g.blocksTool('bash')).toBe(true);
  expect(()=>g.report({goalId:g.id,revision:1,state:'continue',steps:accepted.steps.map(s=>({...s,complete:false}))})).toThrow('закрыт');
  g.amend('Уточнение пользователя');expect(g.blocksTool('edit')).toBe(false);
  expect(g.next(fauxAssistantMessage('Готово'))).toBeNull();expect(g.error).toContain('уточнения');
});

it('allows a missing report to identify real remaining work, then unlocks only the accepted plan',()=>{
  const g=new FinishGoal();expect(g.next(fauxAssistantMessage('Промежуточный результат'))).toBe(1);
  expect(g.blocksTool('write')).toBe(true);expect(g.blocksTool('update_goal')).toBe(false);
  expect(g.next(fauxAssistantMessage(partial))).toBe(2);expect(g.blocksTool('write')).toBe(false);
  expect(g.guidance()).toContain('G2');expect(g.guidance()).not.toContain('G1');
  expect(g.next(fauxAssistantMessage(done))).toBeNull();expect(g.error).toBeNull();
});

it('accepts canonical first-plan IDs without allowing substitution, and never arms a terminal wait', () => {
  const goal = new FinishGoal();
  const ref = { goalId:goal.id, revision:0 };
  const steps = ['A','B'].map((title,i) => ({ title,id:`G${i+1}`,complete:true,evidence:'checked' }));
  const wait = { operation:'fixture',minutes:1 };
  expect(() => goal.report({...ref,state:'continue',steps:[steps[1],steps[0]],wait})).toThrow();
  expect(() => goal.report({...ref,state:'done',steps:[steps[0],{...steps[1],complete:false}],wait})).toThrow();
  expect(goal.view().revision).toBe(0);
  expect(goal.report({...ref,state:'done',steps,wait})).toMatchObject({state:'done',revision:1,wait:undefined});
  const blocked = new FinishGoal();
  expect(blocked.report({goalId:blocked.id,revision:0,state:'blocked',blocker:'choose',steps:[],wait})).toMatchObject({state:'blocked',wait:undefined});
});

it('rejects stale or substituted plans and cannot close with pending Hub work', () => {
  const goal = new FinishGoal(0, 'Проверить');
  const steps = [{ title: 'Подготовка', complete: true, evidence: 'Файл проверен' }, { title: 'Проверка', complete: true, evidence: 'Тест прошёл' }];
  const ref = { goalId: goal.id, revision: 0 };
  const first = goal.report({ ...ref, state: 'continue', steps });
  expect(() => goal.report({ ...ref, state: 'done', steps })).toThrow('ревизия');
  const current = { goalId: goal.id, revision: first.revision };
  expect(() => goal.report({ ...current, state: 'done', steps: first.steps.map(s => ({ ...s, title: 'подмена' })) })).toThrow();
  goal.reserveHubOperation('key', 'hub-a', 'command-1');
  expect(() => goal.report({ ...current, state: 'done', steps: first.steps })).toThrow('Hub');
  goal.observeHubOperation('hub-a', 'command-1', { id: 'command-1', state: 'done' });
  expect(goal.report({ ...current, state: 'done', steps: first.steps }).state).toBe('done');
});

it('settles the original command as failed after a provider socket error instead of starting a goal round', async () => {
  const owner = h = await harness(), dir = owner.project('goal-socket-error'), id = await newSession(owner, dir);
  owner.runtime.saveSettings({ ...owner.runtime.settings(), retry: { enabled: false } });
  const error = 'Connection error.: other side closed (UND_ERR_SOCKET)';
  owner.scripted.setResponses([fauxAssistantMessage(partial), fauxAssistantMessage('', { stopReason: 'error', errorMessage: error })]);
  await owner.command(promptCommand(owner, 'goal-socket', id, dir, '/finish Проверь результат'));
  const receipt = await owner.waitReceipt('goal-socket', ['completed', 'failed', 'cancelled']);
  expect(receipt.state).toBe('failed');
  expect(receipt.error).toContain('UND_ERR_SOCKET');
  expect(owner.scripted.calls()).toBe(2);
});

it('waits for the owner instead of retrying a blocked goal', async () => {
  const owner = h = await harness(), dir = owner.project('goal-blocker'), id = await newSession(owner, dir);
  owner.scripted.setResponses([async () => fauxAssistantMessage('Какой файл выбрать?\nИтог: нужен человек')]);
  await owner.command(promptCommand(owner, 'goal-blocked', id, dir, 'Доведи до конца: собери отчёт'));
  const receipt = await owner.waitReceipt('goal-blocked', ['completed', 'failed']);
  expect(receipt.state).toBe('failed');
  expect(receipt.error).toContain('нужно решение пользователя');
});

it('Stop cancels the continuing run without a third model call', async () => {
  const owner = h = await harness(), dir = owner.project('goal-stop'), id = await newSession(owner, dir);
  let second!: () => void;
  const started = new Promise<void>(resolve => { second = resolve; });
  owner.scripted.setResponses([fauxAssistantMessage(partial), async (_context, options) => {
    second();
    const signal = options?.signal;
    if (signal && !signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    return fauxAssistantMessage('Остановлено', { stopReason: 'aborted' });
  }]);
  await owner.command(promptCommand(owner, 'goal-running', id, dir, '/finish Выполни проверку'));
  await started;
  await owner.command({ id: 'goal-stop', kind: 'abort', sessionID: id, directory: dir, payload: {} });
  expect((await owner.waitReceipt('goal-running', ['cancelled', 'failed', 'completed'])).state).toBe('cancelled');
  expect(owner.scripted.calls()).toBe(2);
});

it('keeps stable step IDs and does not accept a replacement step as progress', () => {
  const goal = new FinishGoal(0);
  expect(goal.next(fauxAssistantMessage(partial), 1)).toBe(1);
  expect(goal.snapshot().map(step => [step.id, step.title, step.complete])).toEqual([
    ['G1', 'Подготовка', true], ['G2', 'Проверка', false],
  ]);
  expect(goal.next(fauxAssistantMessage(done.replace('Проверка', '[G2] Иная задача')), 2)).toBe(2);
  expect(goal.snapshot()[1].complete).toBe(false);
  expect(goal.next(fauxAssistantMessage(done.replace('Проверка', '[G2] Проверка').replace('Подготовка', '[G1] Подготовка')), 3)).toBeNull();
  expect(goal.snapshot().every(step => step.complete)).toBe(true);
});

it('does not close a reported goal on an unconfirmed Hub operation', () => {
  const goal = new FinishGoal(0);
  goal.reserveHubOperation('key', 'hub-a', 'command-1');
  expect(goal.next(fauxAssistantMessage(done), 1)).toBe(1);
  goal.observeHubOperation('hub-b', 'command-1', { id: 'command-1', state: 'done' });
  expect(goal.next(fauxAssistantMessage(done), 2)).toBe(2);
  goal.observeHubOperation('hub-a', 'command-1', { id: 'command-1', state: 'done' });
  expect(goal.next(fauxAssistantMessage(done), 3)).toBeNull();
  expect(goal.error).toBeNull();
});

it('keeps one Hub command after a lost ACK across real Pi continuation', async () => {
  const mutations: string[] = [], checks: string[] = [];
  const broker: Broker = { kind: 'supervisor', available: () => true,
    async call<T>(method: string, args: Record<string, unknown>): Promise<T> {
      if (method === 'hub.identity') return { scope: 'fixture-hub' } as T;
      const path = args.path;
      if (path === 'model-services/catalog') return { schema: 1, routes: [] } as T;
      if (path === 'remote/overview') return { devices: [{ id: 'test-device', overview: { sessions: [{ id: 'test-chat' }] } }] } as T;
      if (path === 'remote/command') {
        mutations.push((args.body as { id: string }).id);
        throw new Error('fixture: lost response after acceptance');
      }
      if (path === 'remote/command?id=original') {
        checks.push(path);
        return { id: 'original', state: 'done' } as T;
      }
      return {} as T;
    },
  };
  const owner = h = await harness({ broker }), dir = owner.project('goal-delivery'), id = await newSession(owner, dir, {
    permission: [{ permission: '*', pattern: '*', action: 'allow' }],
  });
  const send = { action: 'prompt', recipient: 'test-device', recipientSession: 'test-chat', text: 'Review fixture' };
  const tool = (toolId: string, args: Record<string, string>) => fauxAssistantMessage([
    fauxToolCall('hub_exchange', args, { id: toolId }),
  ], { stopReason: 'toolUse' });
  const started = '- [x] Подготовка — готова\n- [ ] Проверка — команда ждёт подтверждения\nИтог: продолжить';
  owner.scripted.setResponses([
    tool('original', send),
    async context => { expect(JSON.stringify(context.messages)).toContain('lost response after acceptance'); return fauxAssistantMessage(started); },
    tool('duplicate', send),
    async context => {
      expect(JSON.stringify(context.messages)).toContain('Повтор команды Hub не отправлен');
      return tool('receipt', { action: 'command', id: 'original' });
    },
    async context => { expect((context.messages as Array<{ role: string; content: unknown; toolCallId?: string }>).find(message => message.toolCallId === 'receipt')?.content).toEqual(expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining('"state":"done"') })])); return fauxAssistantMessage(done); },
  ]);
  await owner.command(promptCommand(owner, 'goal-delivery', id, dir, '/finish Передай и проверь результат'));
  const receipt = await owner.waitReceipt('goal-delivery', ['completed', 'failed', 'rejected', 'cancelled']);
  expect(receipt.state, receipt.error ?? undefined).toBe('completed');
  expect(mutations).toEqual(['original']);
  expect(checks).toEqual(['remote/command?id=original']);
});

it('bounds repetition, budget, and does not recognise quotes or unsupported success', () => {
  expect(goalRequested('Объясни, что значит /finish задача')).toBe(false);
  expect(goalRequested('/finish ')).toBe(false);
  const goal = new FinishGoal(0);
  const unfinished = fauxAssistantMessage(partial.replace('продолжить', 'готово'));
  expect(goal.next(unfinished, 1)).toBe(1);
  expect(goal.next(unfinished, 2)).toBe(2);
  expect(goal.next(unfinished, 3)).toBeNull();
  expect(goal.error).toContain('не продвинулся');
  const external = new FinishGoal(0);
  for (const [index, evidence] of ['encode запущен', 'encode завершён', 'sample запущен', 'sample завершён'].entries()) {
    expect(external.next(fauxAssistantMessage(partial.replace('Проверка\n', `Проверка — ${evidence}\n`)), index + 1)).toBe(index + 1);
  }
  expect(external.next(fauxAssistantMessage(done), 5)).toBeNull();
  expect(external.error).toBeNull();
  const narrowed = new FinishGoal(0);
  expect(narrowed.next(unfinished, 1)).toBe(1);
  expect(narrowed.next(fauxAssistantMessage(done.replace('Проверка — тест прошёл', 'Отчёт — записан')), 2)).toBe(2);
  const delayed = new FinishGoal(0);
  expect(GOAL_BUDGET_MS).toBe(3_600_000);
  expect(delayed.next(unfinished, 15 * 60_000)).toBe(1);
  expect(delayed.next(unfinished, 59 * 60_000)).toBe(2);
  expect(delayed.next(fauxAssistantMessage(partial.replace('Проверка\n', 'Проверка — образец получен\n')), 60 * 60_000)).toBeNull();
  expect(delayed.error).toContain('лимит времени (60 мин.)');
  const capped = new FinishGoal(0);
  for (let i = 1; i <= 6; i++) {
    expect(capped.next(fauxAssistantMessage(partial.replace('Проверка\n', `Проверка — проверено ${i} образцов\n`)), i)).toBe(i);
  }
  expect(capped.next(unfinished, 7)).toBeNull();
  expect(capped.error).toContain('лимит автопродолжений (6)');
});
