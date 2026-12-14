import {afterEach,expect,it} from 'vitest';
import {fauxAssistantMessage as answer} from '../../src/sdk/testing.ts';
import {harness,newSession,promptCommand,type Harness} from '../helpers.ts';
import {DICTATION_CONTEXT} from '../../src/policy/dictation.ts';
let h:Harness;
afterEach(async()=>{await h?.stop();});

it('omits irrelevant recent lessons and empty precision hints on short turns, retaining matching advice',async()=>{
  h=await harness();const target=h.model();
  const saved=await h.request('PUT','/settings/harness',{target,profile:{...target,precision:'on'},expected:null});
  expect(saved.status).toBe(200);
  const dir=h.project('economy'),sid=await newSession(h,dir);
  h.runtime.lessons.add(dir,'TS7015: проверь тип индекса.');
  for(let i=0;i<5;i++)h.runtime.lessons.add(dir,`UNRELATED${i} установка пакетов`);
  const seen:string[]=[];
  for(const [i,text] of ['Сколько будет 2+2?','Проверь TS7015. Только read.','Продолжай'].entries()){
    h.scripted.setResponses([ctx=>{seen.push(JSON.stringify(ctx.messages.at(-1)));return answer('4');}]);
    const id=`economy-${i}`;await h.command(promptCommand(h,id,sid,dir,text));
    expect((await h.waitReceipt(id,['completed','failed'])).state).toBe('completed');
  }
  expect(seen.join('')).not.toContain('UNRELATED');
  expect(seen[0]).not.toContain('Справка:');
  expect(seen[1]).not.toContain('Ограничения текущей задачи:');
  for(const turn of seen.slice(1))expect(turn).toContain('проверь тип индекса');
});
it('keeps the mixed dictation warning short and preserves ambiguity and access safeguards',()=>{
  expect(DICTATION_CONTEXT).toMatch(/уточни/iu);
  expect(DICTATION_CONTEXT).toMatch(/не даёт/iu);
  expect(DICTATION_CONTEXT.length).toBeLessThan(300);
});
