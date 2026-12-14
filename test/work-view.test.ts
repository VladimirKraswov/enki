import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { workView } from '../src/chat/workView';
import { ExecutionCard, executionPhase } from '../src/components/ExecutionCard';
import type { MessagePart } from '../src/api/types';

function fixture() {
  const slot: Parameters<typeof workView>[0] = {messages:{},messageOrder:['old','user','now'],partsByMessage:{},parts:{}};
  for (const id of slot.messageOrder) slot.messages[id] = {id, sessionID:'s', role:id==='user'?'user':'assistant', time:{created:10}};
  function tool(name: string, state: MessagePart['state'], messageID='now') {
    const id = String(Object.keys(slot.parts).length);
    (slot.partsByMessage[messageID] ??= []).push(id);
    slot.parts[id] = {type:'tool',tool:name,id,sessionID:'s',messageID,state};
  }
  tool('read',{status:'completed',input:{path:'old.txt'}},'old');
  return {slot,tool};
}
it('distinguishes diagnostic logging from actual workshop receipts without exposing the submitted text',()=>{
  const {slot,tool}=fixture();
  tool('hub_exchange',{status:'completed',input:{action:'log'},output:'{"accepted":true}'});
  tool('hub_exchange',{status:'completed',input:{action:'workshop',text:'PRIVATE'},output:'{"state":"queued"}'});
  tool('hub_exchange',{status:'completed',input:{action:'workshop'},output:'{"state":"running"}'});
  expect(workView(slot).recent.map(r=>r.label)).toEqual(['Журнал Hub · без запуска задачи','Мастерская · в очереди','Мастерская · начата']);
});
const report = JSON.stringify({goalId:'test',state:'continue',steps:[{id:'G1',title:'Собрать приложение',complete:true,evidence:'sensitive'},{id:'G2',title:'Проверить запуск',complete:false}],wait:{operation:'sensitive',minutes:10}});
it('does not display a cancelled step as the next task',()=>{
  const {slot,tool}=fixture();
  tool('update_goal',{status:'completed',output:JSON.stringify({...JSON.parse(report),cancelled:['G2']})});
  expect(workView(slot).plan?.steps.map(step=>step.id)).toEqual(['G1']);
});
it('keeps current work, the reported plan and recent outcomes separate without leaking arguments or previous turns',()=>{
  const {slot,tool}=fixture();
  tool('update_goal',{status:'completed',output:report});
  tool('read',{status:'completed',input:{path:'/sensitive/test.ts'},time:{start:10,end:2011}});
  tool('edit',{status:'error',error:'sensitive'});
  tool('bash',{status:'running',input:{command:'sensitive'},output:'sensitive',time:{start:Date.now()-30000}});
  const work=workView(slot);
  expect(work.recent.map(i=>i.label)).toEqual(['Чтение файла: test.ts','Правка файла']);
  expect(JSON.stringify(work)).not.toContain('sensitive');
  const render=(unconfirmed=false)=>renderToStaticMarkup(createElement(ExecutionCard,{phase:executionPhase({status:{type:'busy'},activeTool:'bash',unconfirmed})!,work}));
  const visible=render().split('<details')[0];
  for(const label of ['1 из 2','Открытый этап: Проверить запуск','Команда в терминале','Ошибка: Правка файла','Без нового вывода','через 10 мин','2 с']) expect(visible).toContain(label);
  expect(render(true)).not.toMatch(/терминале|test.ts|Проверить запуск/);
});
it('bounds recent actions, ignores malformed plans and rejects cross-session parts',()=>{
  const {slot,tool}=fixture();
  tool('get_goal',{status:'completed',output:report});
  tool('update_goal',{status:'completed',output:'{'});
  for(let i=0;i<5;i++) tool('read',{status:'completed',input:{path:`${i}.ts`}});
  slot.parts['7'].sessionID='another';
  const work=workView(slot);
  expect(work.plan).toBeUndefined();
  expect(work.recent.map(i=>i.label)).toEqual(['Чтение файла: 1.ts','Чтение файла: 2.ts','Чтение файла: 3.ts']);
});
