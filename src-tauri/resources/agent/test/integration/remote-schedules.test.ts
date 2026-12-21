import {it,expect} from 'vitest';
import {harness} from '../helpers.ts';
import {remoteScheduleCommand,scheduleRevision} from '../../src/remote/schedules.ts';
import {ScheduleStore} from '../../src/schedule/store.ts';
import {remoteDetail,REMOTE_DETAIL_BUDGET} from '../../src/remote/snapshot.ts';

it('scopes timer reads/edits/deletion to one chat and preserves id, model, paused intent and occurrence on rule-only edits',async()=>{
 const h=await harness();try{
  const directory=h.project('timers'),record=h.runtime.registry.create({directory,model:h.model()}),other=h.runtime.registry.create({directory,model:h.model()});
  const task=h.runtime.scheduler.add({directory,sessionID:record.id,title:'Fixture',prompt:'Original rules',minutes:30,mode:'repeat',model:h.model()});
  const run=(kind:string,payload:Record<string,unknown>,session=record.id)=>remoteScheduleCommand(h.runtime,{id:'fixture',kind,session,payload}) as any;
  expect(()=>run('schedule.read',{id:task.id},other.id)).toThrow(/этом чате/);
  const read=run('schedule.read',{id:task.id}).task;expect(read.prompt).toBe('Original rules');
  const updated=run('schedule.update',{id:task.id,expected:read.revision,patch:{prompt:'Edited rules'}}).summary;
  expect(updated.id).toBe(task.id);expect(updated.nextAt).toBe(task.nextAt);
  expect(h.runtime.scheduler.list().tasks[0].model).toEqual(task.model);
  expect(()=>run('schedule.remove',{id:task.id,expected:read.revision})).toThrow(/изменён/);
  expect(()=>run('schedule.update',{id:task.id,expected:updated.revision,patch:{sessionID:other.id}})).toThrow(/нельзя/);
  const paused=run('schedule.toggle',{id:task.id,expected:updated.revision,enabled:false}).summary;
  const changed=run('schedule.update',{id:task.id,expected:paused.revision,patch:{minutes:45,mode:'once',runAt:Date.now()+3600000}}).summary;
  expect(changed.enabled).toBe(false);expect(changed.mode).toBe('once');expect(changed.minutes).toBe(45);
  expect(()=>run('schedule.remove',{id:task.id,expected:changed.revision},other.id)).toThrow(/этом чате/);
  expect(run('schedule.remove',{id:task.id,expected:changed.revision}).removed).toBe(task.id);expect(h.runtime.scheduler.list().tasks).toHaveLength(0);
  expect(h.runtime.registry.live(record.id)).toBeUndefined();
 }finally{await h.stop();}
});
it('retains a valid edit token across occurrence changes and does not rearm no-op saves or unpause on time changes',async()=>{
 const h=await harness();try{
  const directory=h.project('timers'),record=h.runtime.registry.create({directory,model:h.model()});
  const task=h.runtime.scheduler.add({directory,sessionID:record.id,title:'Occurrence',prompt:'Rules',minutes:15,mode:'repeat',model:h.model()});
  const revision=scheduleRevision(task);
  expect(scheduleRevision({...task,nextAt:task.nextAt+300,state:'waiting',detail:'busy'})).toBe(revision);
  const result=remoteScheduleCommand(h.runtime,{id:'noop',session:record.id,kind:'schedule.update',payload:{id:task.id,expected:revision,patch:{minutes:15,runAt:null}}}) as any;
  expect(result.summary.nextAt).toBe(task.nextAt);
  for(const patch of [{minutes:0},{minutes:1.5},{mode:'bad'},{prompt:''},{prompt:'x'.repeat(20001)},{runAt:Date.now()-1000},{runAt:Date.now()+8*86400000}])expect(()=>remoteScheduleCommand(h.runtime,{id:'invalid',session:record.id,kind:'schedule.update',payload:{id:task.id,expected:revision,patch}})).toThrow();
  expect(h.runtime.scheduler.list().tasks[0]).toEqual(task);
  new ScheduleStore(h.runtime.db,h.runtime.journal).save({...task,state:'dispatching'});
  for(const [kind,extra] of [['schedule.remove',{}],['schedule.update',{patch:{prompt:'Not during dispatch'}}],['schedule.toggle',{enabled:false}]] as const)
    expect(()=>remoteScheduleCommand(h.runtime,{id:'in-flight',session:record.id,kind,payload:{id:task.id,expected:revision,...extra}})).toThrow(/отправляет/);
 }finally{await h.stop();}
});
it('keeps timers with stale project bindings visible and removable, but never resumes or silently repairs them',async()=>{
 const h=await harness();try{
  const directory=h.project('before'),record=h.runtime.registry.create({directory,model:h.model()});
  const task=h.runtime.scheduler.add({directory,sessionID:record.id,title:'Stale binding',prompt:'Keep readable',minutes:15,mode:'repeat',model:h.model()});
  h.runtime.catalog.rehome(record.id,h.project('after'),null);
  const detail=remoteDetail(h.runtime,record.id);expect((detail.schedules as any[])[0].directoryMismatch).toBe(true);
  const run=(kind:string,extra={})=>remoteScheduleCommand(h.runtime,{id:'stale',session:record.id,kind,payload:{id:task.id,expected:scheduleRevision(task),...extra}}) as any;
  expect(run('schedule.read').task.prompt).toBe('Keep readable');
  expect(()=>run('schedule.toggle',{enabled:false})).toThrow(/Папка таймера/);
  expect(()=>run('schedule.update',{patch:{prompt:'New'}})).toThrow(/Папка таймера/);
  expect(run('schedule.remove').removed).toBe(task.id);expect(h.runtime.scheduler.list().tasks).toHaveLength(0);
 }finally{await h.stop();}
});
it('publishes bounded selected-chat timer metadata, never the full rules, even when history cannot load',async()=>{
 const h=await harness();try{
  const directory=h.project('metadata'),record=h.runtime.registry.create({directory,model:h.model()});
  for(let i=0;i<50;i++)h.runtime.scheduler.add({directory,sessionID:record.id,title:'Ж'.repeat(120),prompt:'私'.repeat(20000),minutes:60,mode:'repeat',model:h.model()});
  const detail=remoteDetail(h.runtime,record.id),timers=detail.schedules as any[];
  expect(timers).toHaveLength(50);expect(timers.every(t=>!('prompt' in t) && /^[0-9a-f]{64}$/.test(t.revision))).toBe(true);
  expect(Buffer.byteLength(JSON.stringify(detail))).toBeLessThan(REMOTE_DETAIL_BUDGET);
  expect(JSON.stringify(detail)).not.toContain('私');
 }finally{await h.stop();}
});
