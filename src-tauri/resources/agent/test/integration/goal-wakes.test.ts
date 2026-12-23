import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { harness, newSession, promptCommand, type Harness } from '../helpers.ts';
import { fauxAssistantMessage, fauxToolCall } from '../../src/sdk/testing.ts';
import { FinishGoal } from '../../src/policy/finish-goal.ts';
import { GoalWakes } from '../../src/schedule/goal-wakes.ts';

let h: Harness;
afterEach(async () => { await h?.stop(); });
it('keeps local implementation in the same Pi run after a spurious wait and a premature final answer',async()=>{
 h=await harness();const dir=h.project('inline'), id=await newSession(h,dir,{permission:[{permission:'*',pattern:'*',action:'allow'}]});
 const steps=['Сохранить','Проверить'].map(title=>({title,complete:false,evidence:''}));
 const call=(name:string,args:Parameters<typeof fauxToolCall>[1])=>fauxAssistantMessage([fauxToolCall(name,args)],{stopReason:'toolUse'});
 let goalId='';let accepted:{wait?:unknown}|undefined;
 h.scripted.setResponses([call('get_goal',{}),async({messages})=>{
  const r=messages.findLast(m=>m.role==='toolResult');if(r?.role!=='toolResult'||r.content[0].type!=='text')throw Error('no plan');
  goalId=JSON.parse(r.content[0].text).goalId;
  return call('update_goal',{goalId,revision:0,steps,state:'continue',wait:{operation:'git status',minutes:1}});
 },async({messages})=>{
  const r=messages.findLast(m=>m.role==='toolResult');if(r?.role==='toolResult'&&r.content[0].type==='text')accepted=JSON.parse(r.content[0].text);
  return fauxAssistantMessage('План принят. Действия остановлены.');
 },async({tools})=>{expect(tools.some(t=>t.name==='write')).toBe(true);return call('write',{path:'result.txt',content:'ok'});},
 call('read',{path:'result.txt'}),call('get_goal',{}),async({messages})=>{
  const r=messages.findLast(m=>m.role==='toolResult');if(r?.role!=='toolResult'||r.content[0].type!=='text')throw Error('no revision');
  const g=JSON.parse(r.content[0].text);expect(g.goalId).toBe(goalId);expect(g.wakes).toBe(0);
  return call('update_goal',{goalId,revision:g.revision,steps:g.steps.map((s:typeof steps[number],i:number)=>({id:`G${i+1}`,title:s.title,complete:true,evidence:'result.txt: ok'})),state:'done'});
 },fauxAssistantMessage('Файл проверен.')]);
 await h.command(promptCommand(h,'inline',id,dir,'/finish Создай и проверь result.txt'));
 const receipt=await h.waitReceipt('inline',['completed','failed']);
 expect(h.runtime.scheduler.list({sessionID:id}).tasks).toEqual([]);
 expect(accepted).toMatchObject({revision:1,state:'continue',nextAction:expect.stringContaining('сейчас')});
 expect(accepted?.wait).toBeUndefined();expect(receipt.state,receipt.error??'').toBe('completed');
 expect(readFileSync(join(dir,'result.txt'),'utf8')).toBe('ok');expect(h.scripted.calls()).toBe(8);
});

it('releases Pi while waiting, checks the same job on two wakes, then closes the original plan', async () => {
  h = await harness();
  const dir = h.project('overnight'), id = await newSession(h, dir,{permission:[{permission:'bash',pattern:'*',action:'allow'}]});
  const steps = [{ title: 'Запуск', complete: true, evidence: 'job-test' }, { title: 'Проверка файла', complete: false, evidence: '57%' }];
  let goalId = '', rev = -1;
  const call = (name: string, args: Parameters<typeof fauxToolCall>[1], tag: string) => fauxAssistantMessage([fauxToolCall(name, args, { id: tag })], { stopReason: 'toolUse' });
  for (let turn = 0; turn < 3; turn++) {
    h.scripted.setResponses([
      call('bash',{command:turn===2?'echo job-test completed':'echo job-test running'},`status${turn}`),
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

it('does not turn a plan label, invented ID or stale result into a timer',()=>{
 const steps=[{title:'A',complete:true,evidence:'job-1'},{title:'B',complete:false,evidence:''}];
 for(const operation of ['локальное проектирование','git status','initial-inspection','job-1','job-11']){
  const g=new FinishGoal();g.observeStatus('bash','job-1 running');g.observeStatus('bash','job-1 completed');g.observeStatus('get_goal','job-1 running');
  const view=g.report({goalId:g.id,revision:0,steps,state:'continue',wait:{operation,minutes:1}});
  expect(view.wait).toBeUndefined();expect(g.blocksTool('edit')).toBe(false);expect(view.steps).toHaveLength(2);
 }
});

it('matches exact running IDs, not prefixes, already settled Hub jobs or arbitrary counters',()=>{
 for(const [id,allowed] of [['job-42',true],['job-4',false],['125',false],['hub-1',false],['hub-2',true]] as const){
  const g=new FinishGoal();
  for(const [key,state] of [['hub-1','done'],['hub-2','queued']]){
   g.reserveHubOperation(key,'test',key);g.observeHubOperation('test',key,{id:key,state});
  }
  g.observeStatus('mesh_test',JSON.stringify({id:'job-42',state:'running',count:125}));
  const result=g.report({goalId:g.id,revision:0,steps:[{title:'A',complete:false,evidence:''},{title:'B',complete:false,evidence:''}],state:'continue',wait:{operation:id,minutes:1}});
  expect(result.wait?.operation).toBe(allowed?id:undefined);
  expect(g.blocksTool('write')).toBe(allowed);
 }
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
  g.observeStatus('bash','job-1 running');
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
