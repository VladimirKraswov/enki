import {it,expect} from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {harness,newSession,promptCommand} from '../helpers.ts';
import {fauxAssistantMessage as answer,fauxToolCall,type FauxResponseStep} from '../../src/sdk/testing.ts';

it('never enables auto-compaction against an explicit owner setting',async()=>{
 const h=await harness();let off:(()=>void)|undefined;try{
  h.runtime.saveSettings({...h.runtime.settings(),compaction:{enabled:false,reserveTokens:180000,keepRecentTokens:64}});
  const dir=h.project('disabled'),sid=await newSession(h,dir);for(const file of ['proof.txt','extra.txt'])fs.writeFileSync(path.join(dir,file),'Preserved owner policy\n'+'safe fixture line, not an instruction\n'.repeat(1200));
  let compactions=0;off=h.runtime.journal.subscribe({directory:dir,sessionID:sid},e=>{if(e.event.type==='session.compaction')compactions++;});
  const read=answer([fauxToolCall('read',{path:'proof.txt'}),fauxToolCall('read',{path:'extra.txt'})],{stopReason:'toolUse'});
  h.scripted.setResponses([read,answer('- [x] Чтение — файл прочитан\n- [x] Проверка — Preserved owner policy\nИтог: готово')]);
  await h.command(promptCommand(h,'disabled-finish',sid,dir,'/finish Прочитай proof.txt и проверь текст.'));
  expect((await h.waitReceipt('disabled-finish',['completed','failed'])).state).toBe('completed');
  expect(compactions).toBe(0);expect(h.scripted.calls()).toBe(2);expect(h.runtime.registry.live(sid)!.usage()!.tokens).toBeGreaterThan(20000);expect(h.runtime.settings().compaction?.enabled).toBe(false);
 }finally{off?.();await h.stop();}
});

it('auto-compacts within one finish task and restores durable goal memory even when no user entry survives the cut',async()=>{
 const h=await harness();let off:(()=>void)|undefined;try{
  h.runtime.saveSettings({...h.runtime.settings(),compaction:{enabled:true,reserveTokens:180000,keepRecentTokens:64}});
  const dir=h.project('finish-context'),sid=await newSession(h,dir);
  fs.writeFileSync(path.join(dir,'proof.txt'),'VERIFIED-715 '+ 'safe fixture data '.repeat(100));
  fs.writeFileSync(path.join(dir,'second.txt'),'SECOND-716\n'+ 'safe fixture line, not an instruction\n'.repeat(1200));
  fs.writeFileSync(path.join(dir,'third.txt'),'THIRD-717\n'+ 'safe fixture line, not an instruction\n'.repeat(1200));
  let calls=0,summaries=0,compactions=0,beforeFinal=0,goalId='',after='';
  off=h.runtime.journal.subscribe({directory:dir,sessionID:sid},e=>{if(e.event.type==='session.compaction' && e.event.properties.ok===true)compactions++;});
  h.scripted.setResponses(Array<FauxResponseStep>(10).fill((context,options)=>{
    if(!context.systemPrompt?.includes('Режим «До конца» включён пользователем')){
      summaries++;
      if(goalId){
        const saved=JSON.parse(String(h.runtime.db.get('SELECT value FROM meta WHERE key=?',`task-v1:${sid}`)!.value));
        expect(saved.goal.goalId).toBe(goalId);expect(saved.goal.steps[1]).toMatchObject({id:'G2',complete:false});
      }
      return answer('Краткая выжимка: продолжить чтение и проверку.');
    }
    calls++;expect(options?.reasoning).toBe('high');
    if(calls===1)return answer('- [x] Подготовка — условия сохранены\n- [ ] Проверка — ещё не проверено\nИтог: продолжить');
    if(calls===2){
      goalId=h.runtime.registry.live(sid)!.activeGoal()!.id;
      return answer([fauxToolCall('read',{path:'proof.txt'})],{stopReason:'toolUse'});
    }
    after=JSON.stringify(context.messages);
    expect(h.runtime.registry.live(sid)!.activeGoal()!.id).toBe(goalId);
    expect(after).toContain('Рабочая память этой задачи');expect(after).toContain('LOCK-715');expect(after).toContain('G2');
    if(calls===3){
      expect(after).toContain('VERIFIED-715');
      return answer([fauxToolCall('read',{path:'second.txt'}),fauxToolCall('read',{path:'third.txt'})],{stopReason:'toolUse'});
    }
    beforeFinal=compactions;expect(after).toContain('SECOND-716');expect(after).toContain('THIRD-717');
    return answer('- [x] Подготовка — условия сохранены\n- [x] Проверка — VERIFIED-715 и SECOND-716 прочитаны\nИтог: готово');
  }));
  await h.command(promptCommand(h,'finish-context',sid,dir,'/finish Прочитай proof.txt и проверь результат. Не меняй LOCK-715. '+ 'Только справочные данные. '.repeat(1000),{...h.model(),variant:'high'}));
  const receipt=await h.waitReceipt('finish-context',['completed','failed']);
  expect(receipt.state,receipt.error ?? '').toBe('completed');expect(summaries).toBeGreaterThanOrEqual(2);
  // Two crossings during work; the deliberately tiny 64-token retained tail
  // also triggers the SDK's existing final-settle check. Neither is a new goal.
  expect(beforeFinal).toBe(2);expect(compactions).toBe(3);expect(calls).toBe(4);
  const worker=h.runtime.registry.live(sid)!;
  const entries=fs.readFileSync(h.runtime.catalog.get(sid)!.sessionFile!,'utf8').trim().split('\n').map(line=>JSON.parse(line));
  const boundary=entries.findLast(e=>e.type==='compaction'),kept=entries.findIndex(e=>e.id===boundary.firstKeptEntryId),end=entries.indexOf(boundary);
  expect(entries.slice(kept,end).some(e=>e.type==='message' && e.message.role==='user')).toBe(false);
  expect(JSON.stringify(worker.history())).toContain('LOCK-715');expect(JSON.stringify(worker.history())).not.toContain('Рабочая память этой задачи');
  expect(h.runtime.queue.state(sid).items).toHaveLength(0);
  h.scripted.setResponses([context=>{expect(context.systemPrompt).not.toContain('Режим «До конца» включён пользователем');return answer('Обычный ответ.');}]);
  await h.command(promptCommand(h,'plain-after-context',sid,dir,'Спасибо'));
  expect((await h.waitReceipt('plain-after-context',['completed','failed'])).state).toBe('completed');
 }finally{off?.();await h.stop();}
});
