import fs from 'node:fs';
import path from 'node:path';
import {afterEach,expect,it} from 'vitest';
import {harness,newSession,promptCommand,type Harness} from '../helpers.ts';
import {fauxAssistantMessage as answer,fauxToolCall} from '../../src/sdk/testing.ts';
import {remoteOverview} from '../../src/remote/snapshot.ts';
import type {ProvidersDTO} from '../../src/protocol.ts';
import type {HarnessProfile} from '../../src/harness-profile.ts';
let h:Harness;
afterEach(async()=>{await h?.stop();});
const set=(profile:HarnessProfile|null,expected:HarnessProfile|null=null)=>h.request('PUT','/settings/harness',{target:h.model(),profile,expected});

it('uses model-specific limits on open sessions, refuses stale saves, isolates models and survives restart and reset',async()=>{
  h=await harness();const data=h.data;
  const p:HarnessProfile={...h.model(),instructions:'compact',threshold:70,tools:'compact',memory:'off',note:'fixture-pref-19'};
  const dir=h.project('profiles'),sid=await newSession(h,dir);
  const read=async()=> (await h.request<ProvidersDTO>('GET','/providers')).body.all.find(row=>row.id===p.providerID)!.models;
  const before=await read();const old=h.runtime.settings().defaultPolicy;
  h.scripted.setResponses([answer('OK')]);await h.command(promptCommand(h,'open',sid,dir,'Здравствуйте'));await h.waitReceipt('open',['completed']);
  expect((await set(p)).status).toBe(200);
  expect((await set({...p,threshold:40})).status).toBe(409);
  expect((await set({...p,threshold:98},p)).status).toBe(400);
  expect((await set({...p,modelID:'other'},p)).status).toBe(400);
  expect((await h.request('PUT','/settings',{harnessProfiles:[]})).status).toBe(400);
  expect((await h.request('PUT','/settings',{compaction:{enabled:true,thresholds:[p]}})).status).toBe(400);
  expect((await h.request('PUT','/settings/harness',{target:h.model(),expected:p,profile:{defaultPolicy:'full'}})).status).toBe(400);
  expect((await read())[p.modelID].limit?.budget?.triggerTokens).toBe(140000);
  expect((await read())[h.model('medium').modelID]).toEqual(before[h.model('medium').modelID]);
  expect(JSON.stringify(remoteOverview(h.runtime,null))).not.toContain(p.note!);
  const seen:string[]=[];h.runtime.lessons.add(dir,'Урок про проверку профиля fixture-lesson');
  h.scripted.setResponses([async c=>{seen.push(c.systemPrompt,JSON.stringify(c.messages));return answer('Ответ');}]);
  await h.command(promptCommand(h,'with-profile',sid,dir,'Проверка профиля'));await h.waitReceipt('with-profile',['completed']);
  expect(seen[0]).toContain(p.note!);expect(seen[0]).toContain('На простой вопрос ответь сразу');expect(seen[1]).not.toContain('fixture-lesson');
  expect(h.runtime.settings().defaultPolicy).toBe(old);expect(h.runtime.catalog.get(sid)?.model?.modelID).toBe(p.modelID);
  await h.stop();h=await harness({data});expect(h.runtime.settings().harnessProfiles).toEqual([p]);
  expect((await set(null,p)).status).toBe(200);expect((await read())[p.modelID].limit).toEqual(before[p.modelID].limit);
});

it('attaches only relevant catalogue and project hints across continue and topic change, never loads a skill body',async()=>{
  h=await harness();const dir=h.project('hints'),root=h.project('sources');
  for(const [name,description] of [['error-guide','Ошибка TS2468 проверка projectCache'],['unrelated','Обрезка видео']]){
    fs.mkdirSync(path.join(root,name));fs.writeFileSync(path.join(root,name,'SKILL.md'),`---\nname: ${name}\ndescription: ${description}\n---\n\nPRIVATE_BODY`);
  }
  await h.request('PUT','/settings',{skillPaths:[root]});
  await set({...h.model(),memory:'relevant',hints:true});
  h.runtime.lessons.add(dir,'TS2468: отдельно проверь projectCache');
  h.runtime.lessons.add(h.project('other'),'TS2468: FOREIGN');
  const sid=await newSession(h,dir),shots:string[]=[];
  for(const [i,msg] of ['Исправь TS2468 projectCache','Продолжай','Проверь диктовку'].entries()){
    h.scripted.setResponses([async c=>{shots.push(c.systemPrompt+' '+JSON.stringify(c.messages.findLast(m=>m.role==='user')));return answer('Ответ');}]);
    await h.command(promptCommand(h,'hint-'+i,sid,dir,msg));await h.waitReceipt('hint-'+i,['completed']);
  }
  for(const s of shots){expect(s).toContain('Обрезка видео');expect(s).not.toContain('PRIVATE_BODY');expect(s).not.toContain('FOREIGN');}
  for(const s of shots.slice(0,2)){expect(s).toContain('отдельно проверь');expect(s).toContain('Кандидаты из каталога');}
  expect(shots[2]).not.toContain('отдельно проверь');expect(shots[2]).not.toContain('Кандидаты из каталога');
});

it('strict mode never adds a second turn after successful checks or an explicit question',async()=>{
  h=await harness();await set({...h.model(),review:'strict'});
  const dir=h.project('verified'),sid=await newSession(h,dir,{permission:[{permission:'*',pattern:'*',action:'allow'}]});
  const call=(name:string,args:Parameters<typeof fauxToolCall>[1])=>answer([fauxToolCall(name,args)],{stopReason:'toolUse'});
  h.scripted.setResponses([call('write',{path:'proof.txt',content:'done'}),call('bash',{command:'node --test'}),answer('Исправлено.'),answer('Не должно произойти')]);
  await h.command(promptCommand(h,'checked',sid,dir,'Исправь ошибку в файле'));
  expect((await h.waitReceipt('checked',['completed','failed'])).state).toBe('completed');
  expect(h.scripted.pending()).toBe(1);
  h.scripted.setResponses([call('write',{path:'proof.txt',content:'changed'}),answer('Какой тест выбрать?'),answer('Не должно произойти')]);
  await h.command(promptCommand(h,'question',sid,dir,'Исправь ошибку в файле'));
  await h.waitReceipt('question',['completed']);expect(h.scripted.pending()).toBe(1);
});
it('strict review cannot execute the pending tool or repeat a mutation',async()=>{
  h=await harness();await set({...h.model(),review:'strict'});
  const dir=h.project('review-lock'),sid=await newSession(h,dir,{permission:[{permission:'*',pattern:'*',action:'allow'}]});
  const write=(content:string)=>answer([fauxToolCall('write',{path:'proof.txt',content})],{stopReason:'toolUse'});
  h.scripted.setResponses([write('original'),answer('Готово.'),write('second'),answer('Нельзя продолжать')]);
  await h.command(promptCommand(h,'review-lock',sid,dir,'Исправь ошибку в proof.txt'));
  expect((await h.waitReceipt('review-lock',['completed','failed'])).state).toBe('failed');
  expect(h.scripted.calls()).toBe(3);expect(fs.readFileSync(path.join(dir,'proof.txt'),'utf8')).toBe('original');
});

it.each(['standard','guided','strict'] as const)('uses %s review only for a real gap, never on a simple question',async review=>{
  h=await harness();await set({...h.model(),review});const dir=h.project('review');
  const sid=await newSession(h,dir,{permission:[{permission:'edit',pattern:'*',action:'allow'}]});
  const seen:string[]=[];
  h.scripted.setResponses([async c=>{seen.push(c.systemPrompt);return answer([fauxToolCall('write',{path:'a.txt',content:'done'})],{stopReason:'toolUse'});},answer('Готово.'),async c=>{seen.push(JSON.stringify(c.messages));return answer('Файл записан, тесты не выполнялись.');}]);
  await h.command(promptCommand(h,'review',sid,dir,'Исправь ошибку записи в a.txt'));
  expect((await h.waitReceipt('review',['completed','failed'])).state).toBe('completed');
  expect(h.scripted.calls()).toBe(review==='strict'?3:2);
  expect(seen[0].includes('Сценарий fix')).toBe(review!=='standard');
  if(review==='strict')expect(seen[1]).toContain('Нет успешного теста');
  h.scripted.setResponses([answer('4'),answer('Лишний ответ')]);
  await h.command(promptCommand(h,'simple',sid,dir,'Сколько будет 2+2?'));await h.waitReceipt('simple',['completed']);
  expect(h.scripted.pending()).toBe(1);
});
