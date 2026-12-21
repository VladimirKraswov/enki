import {it,expect,vi} from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {harness,promptCommand,gate} from '../helpers.ts';
import {fauxAssistantMessage} from '../../src/sdk/testing.ts';
import {moveRemoteSession,managedChat,chatRoots} from '../../src/remote/projects.ts';

it('moves one idle chat out of and between projects with history, ID, access rules and timers intact',async()=>{
 const h=await harness();
 try {
  const from=h.project('from'),to=h.project('to');fs.writeFileSync(path.join(from,'keep.txt'),'project file');
  const record=h.runtime.registry.create({directory:from,model:h.model(),permission:[{permission:'*',pattern:'*',action:'allow'}]});
  h.scripted.setResponses([fauxAssistantMessage('Сохранённый ответ')]);await h.command(promptCommand(h,'before-move',record.id,from,'Сохранённый вопрос'));
  expect((await h.waitReceipt('before-move',['completed','failed'])).state).toBe('completed');
  const before=h.runtime.registry.historyPage(h.runtime.catalog.get(record.id)!,100).messages;
  const timer=h.runtime.scheduler.add({directory:from,sessionID:record.id,title:'Move fixture',prompt:'No live model',minutes:15,mode:'once',model:h.model()});
  const moved=await moveRemoteSession(h.runtime,record.id,{from,directory:to});
  expect(moved.id).toBe(record.id);expect(moved.directory).toBe(to);expect(moved.permission).toEqual(record.permission);
  expect(h.runtime.registry.historyPage(moved,100).messages).toEqual(before);
  expect(fs.readFileSync(path.join(from,'keep.txt'),'utf8')).toBe('project file');expect(fs.existsSync(path.join(to,'keep.txt'))).toBe(false);
  expect(h.runtime.scheduler.list({sessionID:record.id}).tasks.find(t=>t.id===timer.id)?.directory).toBe(to);
  const outside=await moveRemoteSession(h.runtime,record.id,{from:to,projectless:true});
  expect(outside.id).toBe(record.id);expect(managedChat(outside.directory,chatRoots(h.runtime.paths))).toBe(true);
  expect(h.runtime.registry.historyPage(outside,100).messages).toEqual(before);
  await expect(moveRemoteSession(h.runtime,record.id,{from:to,directory:from})).rejects.toThrow(/уже перенесён/);
  expect(h.runtime.catalog.get(record.id)?.directory).toBe(outside.directory);
 }finally{await h.stop();}
});
it('refuses a queued chat even without an open worker and protects the workshop',async()=>{
 const h=await harness();try{
  const from=h.project('source'),to=h.project('target'),record=h.runtime.registry.create({directory:from,model:h.model()});
  h.runtime.queue.importItem(record.id,from,{id:'pending',text:'Not executed',model:h.model(),state:'ready',parts:[]},'test pause');
  await expect(h.runtime.registry.moveToDirectory(record.id,to)).rejects.toThrow(/завершения работы/);
  expect(h.runtime.catalog.get(record.id)?.directory).toBe(from);h.runtime.queue.remove('pending');
  h.runtime.catalog.update(record.id,{workshop:true});
  await expect(moveRemoteSession(h.runtime,record.id,{from,directory:to})).rejects.toThrow(/закреплена/);
 }finally{await h.stop();}
});
it('fences prompt admission and deletion while an idle worker is closing for a move',async()=>{
 const h=await harness(),closing=gate();let moving:Promise<unknown>|undefined;
 try{
  const from=h.project('source'),to=h.project('target'),record=h.runtime.registry.create({directory:from,model:h.model()});
  const worker=await h.runtime.registry.worker(record.id),close=worker.close.bind(worker);
  worker.close=async(...args)=>{await closing.wait;return close(...args);};
  moving=h.runtime.registry.moveToDirectory(record.id,to);
  expect(h.runtime.registry.activity().closing).toBeGreaterThan(0);
  await expect(h.runtime.registry.worker(record.id)).rejects.toThrow(/переносится/);
  await expect(h.runtime.registry.remove(record.id)).rejects.toThrow(/переносится/);
  closing.open();await moving;expect(h.runtime.catalog.get(record.id)?.directory).toBe(to);
 }finally{closing.open();await moving?.catch(()=>{});await h.stop();}
});
it('rolls back a failed metadata/event transaction without losing either chat or source history',async()=>{
 const h=await harness();try{
  const from=h.project('source'),to=h.project('target'),record=h.runtime.registry.create({directory:from,model:h.model()});
  h.scripted.setResponses([fauxAssistantMessage('Before failure')]);await h.command(promptCommand(h,'write-history',record.id,from,'Keep history'));
  await h.waitReceipt('write-history',['completed']);
  const original=h.runtime.catalog.get(record.id)!,raw=fs.readFileSync(original.sessionFile!);
  const append=h.runtime.journal.append.bind(h.runtime.journal),spy=vi.spyOn(h.runtime.journal,'append').mockImplementation((directory,session,event,transient)=>{
    if(event.type==='session.updated')throw Error('injected event failure');return append(directory,session,event,transient);
  });
  await expect(h.runtime.registry.moveToDirectory(record.id,to)).rejects.toThrow('injected event failure');spy.mockRestore();
  expect(h.runtime.catalog.get(record.id)?.directory).toBe(from);expect(h.runtime.catalog.get(record.id)?.sessionFile).toBe(original.sessionFile);
  expect(fs.readFileSync(original.sessionFile!)).toEqual(raw);
  const moved=await h.runtime.registry.moveToDirectory(record.id,to);expect(fs.readFileSync(moved.sessionFile!)).toEqual(raw);
 }finally{vi.restoreAllMocks();await h.stop();}
});
