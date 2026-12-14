import fs from 'node:fs';
import path from 'node:path';
import {afterEach,expect,it} from 'vitest';
import {harness,newSession,promptCommand,type Harness} from '../helpers.ts';
import {fauxAssistantMessage as answer,fauxToolCall} from '../../src/sdk/testing.ts';
let h:Harness;
afterEach(async()=>{await h?.stop();});
const tool=(name:string,args:Parameters<typeof fauxToolCall>[1])=>answer([fauxToolCall(name,args)],{stopReason:'toolUse'});
const read=()=>tool('read',{path:'case.txt'});
const write=(content:string)=>tool('write',{path:'case.txt',content});
async function setup(denyEdit=false){
  h=await harness();const target=h.model();
  const saved=await h.request('PUT','/settings/harness',{target,profile:{...target,precision:'on'},expected:null});
  const dir=h.project('precision'),file=path.join(dir,'case.txt');fs.writeFileSync(file,'old');
  const sid=await newSession(h,dir,{permission:['read','edit'].map(permission=>({permission,pattern:'*',action:denyEdit&&permission==='edit'?'deny':'allow'}))});
  const run=async(text:string,voice=false,id='precision')=>{
    const cmd=promptCommand(h,id,sid,dir,text);if(voice&&cmd.kind==='prompt')cmd.payload.parts=[{type:'text',text,metadata:{enkiDictated:true}}];
    await h.command(cmd);return h.waitReceipt(id,['completed','failed','rejected']);
  };
  return {run,file,saved};
}
it('rejects a read-only success claim for a named edit',async()=>{
  const {run}=await setup();h.scripted.setResponses([read(),answer('Готово.'),answer('Готово.'),answer('Лишний ход')]);
  expect((await run('Исправь ошибку в case.txt.')).state).toBe('failed');
  expect(h.scripted.calls()).toBe(3);
});
it('denies an unrelated action on a dictated value, then restores normal tools',async()=>{
  const {run,file}=await setup();h.scripted.setResponses([write('bad'),answer('8100')]);
  expect((await run('Используй порт 8100. Ответь только номером.',true)).state).toBe('failed');
  expect(fs.readFileSync(file,'utf8')).toBe('old');
  h.scripted.setResponses([read(),answer('old')]);expect((await run('Прочитай case.txt через read.',false,'next')).state).toBe('completed');
});
const edit=(path='case.txt')=>tool('edit',{path,edits:[{oldText:'old',newText:'new'}]});
it('returns a premature finish to the same SDK and accepts a verified change',async()=>{
  const {run,file}=await setup();h.scripted.setResponses([read(),answer('Готово.'),edit(),answer('ПАТЧ')]);
  expect((await run('Измени файл case.txt. Замени old на new. Только read и edit. Ответь только ПАТЧ.')).state).toBe('completed');
  expect(fs.readFileSync(file,'utf8')).toBe('new');expect(h.scripted.calls()).toBe(4);
});
it('never elevates a denied permission during recovery',async()=>{
  const {run,file}=await setup(true);h.scripted.setResponses([read(),answer('Готово.'),edit(),answer('Исправлено.'),edit()]);
  expect((await run('Измени файл case.txt. Замени old на new.')).state).toBe('failed');
  expect(fs.readFileSync(file,'utf8')).toBe('old');expect(h.scripted.calls()).toBeLessThanOrEqual(4);
});
it('honours a read-only tool list before executing any mutation',async()=>{
  const {run,file}=await setup();h.scripted.setResponses([write('wrong'),answer('Готово.')]);
  expect((await run('Проверь case.txt. Только read.')).state).toBe('failed');
  expect(fs.readFileSync(file,'utf8')).toBe('old');
});
it('rejects scope drift during recovery',async()=>{
  const {run,file}=await setup();const other=path.join(path.dirname(file),'other.txt');fs.writeFileSync(other,'old');
  h.scripted.setResponses([read(),answer('Исправлено.'),edit('other.txt'),answer('Готово.')]);
  expect((await run('Измени файл case.txt. Замени old на new.')).state).toBe('failed');
  expect(fs.readFileSync(other,'utf8')).toBe('old');expect(fs.readFileSync(file,'utf8')).toBe('old');
});
it('never retries a write of identical bytes',async()=>{
  const {run}=await setup();h.scripted.setResponses([read(),write('old'),answer('Готово.'),edit()]);
  expect((await run('Измени файл case.txt.')).state).toBe('failed');expect(h.scripted.calls()).toBe(3);
});
it('does not turn a question into an edit',async()=>{
  const {run,file}=await setup();h.scripted.setResponses([read(),answer('Прочитал. Какой текст нужен?'),edit()]);
  await run('Измени файл case.txt.');expect(h.scripted.calls()).toBe(2);expect(fs.readFileSync(file,'utf8')).toBe('old');
});
it('prevents a second write even if format correction asks for one',async()=>{
  const {run,file}=await setup();h.scripted.setResponses([read(),edit(),answer('ПАТЧ!'),write('bad'),answer('ПАТЧ')]);
  expect((await run('Измени файл case.txt. Ответь только ПАТЧ.')).state).toBe('failed');expect(fs.readFileSync(file,'utf8')).toBe('new');
});
it('refuses an invalid final value after one correction',async()=>{
  const {run}=await setup();h.scripted.setResponses([answer('55'),answer('55'),answer('15')]);
  expect((await run('Уточняю: вместо 55 выбери 15. Ответь только новым значением.')).state).toBe('failed');expect(h.scripted.calls()).toBe(2);
});
it('corrects format once without repeating the edit',async()=>{
  const {run,file,saved}=await setup();h.scripted.setResponses([read(),write('new'),answer('ПАТЧ. Все сделано.'),answer('ПАТЧ')]);
  expect((await run('Измени файл case.txt. Ответь только ПАТЧ.')).state).toBe('completed');
  expect(h.scripted.calls()).toBe(4);expect(saved.status).toBe(200);expect(fs.readFileSync(file,'utf8')).toBe('new');
});
