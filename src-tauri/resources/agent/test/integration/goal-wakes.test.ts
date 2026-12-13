import { afterEach, expect, it } from 'vitest';
import { harness, newSession, promptCommand, type Harness } from '../helpers.ts';
import { fauxAssistantMessage, fauxToolCall } from '../../src/sdk/testing.ts';
import { FinishGoal } from '../../src/policy/finish-goal.ts';
import { GoalWakes } from '../../src/schedule/goal-wakes.ts';

let h: Harness;
afterEach(async () => { await h?.stop(); });
it('releases Pi while waiting, checks the same job on two wakes, then closes the original plan', async () => {
  h = await harness();
  const dir = h.project('overnight'), id = await newSession(h, dir);
  const steps = [{ title: 'Запуск', complete: true, evidence: 'job-test' }, { title: 'Проверка файла', complete: false, evidence: '57%' }];
  let goalId = '', rev = -1;
  const call = (name: string, args: Parameters<typeof fauxToolCall>[1], tag: string) => fauxAssistantMessage([fauxToolCall(name, args, { id: tag })], { stopReason: 'toolUse' });
  for (let turn = 0; turn < 3; turn++) {
    h.scripted.setResponses([
      async ({ tools }) => { expect(tools.some(t => t.name === 'get_goal')).toBe(true); return call('get_goal', {}, `read${turn}`); },
      async ({ messages }) => {
        const result = messages.find(m => 'toolCallId' in m && m.toolCallId === `read${turn}`)!;
        if (!('content' in result) || !Array.isArray(result.content) || result.content[0]?.type !== 'text') throw Error('no goal result');
        const g = JSON.parse(result.content[0].text); goalId ||= g.goalId;
        expect(g.goalId).toBe(goalId); expect(g.revision).toBeGreaterThan(rev); rev = g.revision;
        expect(g.wakes).toBe(turn); expect(g.objective).toBe('Подготовь файл');
        if (turn) expect(g.lastWait.operation).toBe('job-test');
        if (turn) expect(g.steps[0]).toMatchObject({ id: 'G1', evidence: 'job-test' });
        return call('update_goal', { goalId, revision: rev, steps: turn === 0 ? steps : g.steps.map((s: typeof steps[number]) => turn === 2 ? { ...s, complete: true, evidence: 'файл проверен' } : s), state: turn === 2 ? 'done' : 'continue', ...(turn === 2 ? {} : { wait: { operation: 'job-test', minutes: 30 } }) }, `save${turn}`);
      },
      async () => fauxAssistantMessage(turn === 2 ? 'Файл проверен.' : 'Жду job-test.'),
    ]);
    let cmd = 'goal-start';
    if (!turn) await h.command(promptCommand(h, cmd, id, dir, '/finish Подготовь файл'));
    else {
      const tasks = h.runtime.scheduler.list({ sessionID: id }).tasks;
      expect(tasks).toHaveLength(1); const t = tasks[0]; expect(t.minutes).toBe(30);
      expect(new GoalWakes(h.runtime.scheduler).problem(t)).toContain('остановлено');
      cmd = `schedule-${t.id}-${t.nextAt}`;
      h.runtime.scheduler.tick(t.nextAt - 1); expect(h.runtime.ledger.get(cmd)).toBeNull();
      h.runtime.scheduler.tick(t.nextAt);
    }
    const receipt = await h.waitReceipt(cmd, ['completed','failed']); expect(receipt.state, receipt.error ?? '').toBe('completed');
  }
  expect(h.runtime.scheduler.list({ sessionID: id }).tasks).toEqual([]);
});

it('retires only an obsolete disarmed goal wake after a successful manual turn',async()=>{
  h=await harness();const dir=h.project('obsolete-wake'), id=await newSession(h,dir), other=await newSession(h,dir);
  const scheduler=h.runtime.scheduler;
  const make=(sessionID:string,requestKey:string)=>scheduler.add({sessionID,directory:dir,model:h.model(),mode:'once',minutes:5,title:'Check',prompt:'Проверить',requestKey});
  const old=make(id,'finish-wake:obsolete:1');
  scheduler.tick(old.nextAt);expect(scheduler.list({sessionID:id}).tasks[0]).toMatchObject({state:'error',enabled:false});
  const keep=make(id,'manual-reminder'), unrelated=make(other,'finish-wake:unrelated:1');
  h.scripted.setResponses([async()=>fauxAssistantMessage('Проверка завершена.')]);
  await h.command(promptCommand(h,'manual-after-wake',id,dir,'Проверь результат'));
  expect((await h.waitReceipt('manual-after-wake',['completed','failed'])).state).toBe('completed');
  expect(scheduler.list().tasks.map(t=>t.id).sort()).toEqual([keep.id,unrelated.id].sort());
});

it('yields a progressing structured plan across active budgets but not a repeated plan', () => {
  for (const same of [false,true]) {
    const start = Date.now(), g = new FinishGoal(start, 'Собери результаты');
    for (let i=0; i<7; i++) {
      const view = g.view();
      g.report({goalId:g.id,revision:view.revision,state:'continue',steps:[{ id:view.steps[0]?.id,title:'Подготовка',complete:true,evidence:'проверено' },{ id:view.steps[1]?.id,title:'Приёмка',complete:false,evidence:`образец ${same ? 0 : i}` }]});
      if (g.next(fauxAssistantMessage('Проверено'),start+i) === null) break;
    }
    if (same) { expect(g.error).toContain('не продвинулся'); expect(g.wait).toBeUndefined(); }
    else { expect(g.error).toBeNull(); expect(g.wait).toEqual({operation:'G2',nextStep:true,minutes:1}); }
  }
});

it('never claims a parked goal from copied text or IDs, Stop invalidates even an issued ticket', async () => {
  h = await harness(); const dir = h.project('scoped-wake'), id = await newSession(h, dir);
  const wakes = new GoalWakes(h.runtime.scheduler), g = new FinishGoal(Date.now(), 'Проверить файл');
  g.report({ goalId: g.id, revision: 0, state: 'continue', steps: [{title:'Запуск',complete:true,evidence:'job-1'}, {title:'Файл',complete:false,evidence:''}], wait:{operation:'job-1',minutes:10} });
  wakes.park(id, dir, h.model(), g);
  const t = h.runtime.scheduler.list({sessionID:id}).tasks[0];
  const c = { id:'wake',kind:'prompt' as const,sessionID:id,directory:dir,payload:{parts:[],model:t.model,source:'schedule' as const,sourceId:t.id} };
  wakes.authorize(t,c); expect(wakes.claim({...c})).toBeUndefined();
  expect(wakes.problem({...t,prompt:'Иная цель'})).toBeTruthy();
  wakes.cancel(id); expect(() => wakes.claim(c)).toThrow('остановлено');
  expect(h.runtime.scheduler.list({sessionID:id}).tasks).toEqual([]);
  expect(g.canWake(Date.now()+24*60*60_000)).toBe(false);
});
