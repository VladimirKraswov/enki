import {it,expect} from 'vitest';
import {remoteQueueCommand} from '../src/remote/queue.ts';
function fixture() {
  const item={id:'q',text:'Исходный',model:{providerID:'p',modelID:'m'},attachments:[{id:'file'}],state:'ready',held:false};
  const calls:any[]=[];let active=true,turn='turn';
  const runtime={catalog:{get:(id:string)=>({id,origin:'enki'})},dispatcher:{inFlight:()=>active},registry:{live:()=>({remotePreview:()=>({turn,canSteer:active})})},queue:{
    ownerOf:()=> 's',state:()=>({items:[item]}),hold:()=>{item.held=true;return {items:[item]};},
    release:()=>{item.held=false;calls.push('release');return {items:[item]};},
    edit:(_id:string,patch:any)=>{calls.push(patch);item.text=patch.text;},
    remove:()=>{calls.push('remove');return {items:[]};},steer:()=>{calls.push('steer');return {id:'receipt',state:'accepted'};},
  }};
  const run=(kind:string,extra:any={},session='s')=>remoteQueueCommand(runtime as never,{id:'command',session,kind,payload:{item:'q',expected:[item.text,item.model,item.attachments],...extra}});
  return {item,calls,run,setActive:(v:boolean)=>active=v,setTurn:(v:string)=>turn=v};
}
it('reserves and edits in place, preserving attachment references and cancelling without changing text',()=>{
  const f=fixture();f.run('queue.hold');expect(f.item.held).toBe(true);
  f.run('queue.edit',{text:'Доработанный'});expect(f.calls).toEqual([{text:'Доработанный'},'release']);
  expect(f.item.attachments).toEqual([{id:'file'}]);expect(f.item.held).toBe(false);
  f.run('queue.hold');f.run('queue.release');expect(f.item.text).toBe('Доработанный');
});
it('rejects wrong sessions, changed snapshots and sending items before any mutation',()=>{
  const f=fixture();expect(()=>f.run('queue.remove',{},'other')).toThrow(/этого чата/);
  expect(()=>f.run('queue.remove',{expected:['old',f.item.model,f.item.attachments]})).toThrow(/изменилась/);
  f.item.state='sending';expect(()=>f.run('queue.remove')).toThrow(/отправляется/);expect(f.calls).toEqual([]);
});
it('never turns a stale correction into a new idle prompt or targets a new turn',()=>{
  const f=fixture();f.setActive(false);expect(()=>f.run('queue.steer',{turn:'turn'})).toThrow(/задание изменилось/);
  f.setActive(true);f.setTurn('other');expect(()=>f.run('queue.steer',{turn:'turn'})).toThrow(/задание изменилось/);
  expect(f.calls).toEqual([]);f.run('queue.steer',{turn:'other'});expect(f.calls).toEqual(['steer']);
});
it('rejects an oversized UTF-8 editing receipt before reserving the item',()=>{
  const f=fixture();f.item.text='Я'.repeat(120000);
  expect(()=>f.run('queue.hold')).toThrow(/слишком длинный/);expect(f.item.held).toBe(false);
});
it('requires an editing reservation and validates the turn before applying edited text',()=>{
  const f=fixture();expect(()=>f.run('queue.edit',{text:'new'})).toThrow(/Редактор/);
  f.run('queue.hold');expect(()=>f.run('queue.hold')).toThrow(/уже открыт/);
  f.run('queue.hold',{takeOver:true});expect(()=>f.run('queue.steer',{editing:true,text:'new',turn:'old'})).toThrow(/изменилось/);
  expect(f.item.text).toBe('Исходный');expect(f.calls).toEqual([]);
  f.run('queue.steer',{editing:true,text:'new',turn:'turn'});expect(f.calls).toEqual([{text:'new'},'steer']);
});
