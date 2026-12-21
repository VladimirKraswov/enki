import {it,expect} from 'vitest';
import {SignalEvents,SignalPlayer} from '../services/hub/remote-signals.js';
const message=(id:string,created:number,extra:any={})=>({info:{id,role:'assistant',finish:'stop',time:{created,completed:created},...extra},parts:[]});
const snapshot=(messages:any[],extra:any={})=>({device:'d',session:'s',fresh:true,detail:{messages,...extra}});
it('starts silently, ignores tools/partials/summary/stops and deduplicates completed answers',()=>{
  const events=new SignalEvents();expect(events.observe(snapshot([message('old',1)]))).toBeNull();
  expect(events.observe(snapshot([message('old',1),message('tool',2,{finish:'tool-calls'})]))).toBeNull();
  expect(events.observe(snapshot([message('partial',3,{time:{created:3}})]))).toBeNull();
  expect(events.observe(snapshot([message('summary',4,{summary:true})]))).toBeNull();
  expect(events.observe(snapshot([message('stop',5,{error:{name:'MessageAbortedError'}})]))).toBeNull();
  expect(events.observe(snapshot([message('new',6)]))).toBe('complete');
  expect(events.observe(snapshot([message('new',6)]))).toBeNull();
});
it('signals new questions/permissions and prioritises attention/errors over completion',()=>{
  const events=new SignalEvents();events.observe(snapshot([],{questions:[{id:'old'}]}));
  expect(events.observe(snapshot([],{questions:[{id:'old'}]}))).toBeNull();
  expect(events.observe(snapshot([message('one',1)],{questions:[{id:'new'}]}))).toBe('attention');
  expect(events.observe(snapshot([message('two',2)],{permissions:[{id:'permission'}]}))).toBe('attention');
  expect(events.observe(snapshot([message('three',3),message('error',3,{error:{name:'ProviderError'}})]))).toBe('error');
  expect(events.observe(snapshot([message('error',3,{error:{name:'ProviderError'}})]))).toBeNull();
});
it('rebases silently on reconnect/device/session changes and ignores older loaded history',()=>{
  const events=new SignalEvents();events.observe(snapshot([message('a',10)]));
  expect(events.observe(snapshot([message('older',2),message('a',10)]))).toBeNull();
  events.observe({...snapshot([]),fresh:false});expect(events.observe(snapshot([message('b',12)]))).toBeNull();
  expect(events.observe({...snapshot([message('c',15)]),session:'other'})).toBeNull();
  expect(events.observe({...snapshot([message('d',16)]),device:'other'})).toBeNull();
});
it('keeps deduplication bounded and does not replay old events after eviction',()=>{
  const events=new SignalEvents();events.observe(snapshot([]));
  expect(events.observe(snapshot(Array.from({length:600},(_,i)=>message('m'+i,i+1))))).toBe('complete');
  expect(events.seen.size).toBeLessThanOrEqual(512);
  expect(events.observe(snapshot([message('m0',1)]))).toBeNull();
});
function setup() {
  const values=new Map<string,string>(),vibrations:any[]=[],notes:number[]=[];let time=0,quiet=false,stopped=0;
  const storage={getItem:(key:string)=>values.get(key)||null,setItem:(key:string,v:string)=>values.set(key,v)};
  class Audio {
    state='running';currentTime=0;destination={};onstatechange:any;
    async resume(){this.state='running';}async close(){this.state='closed';}
    createOscillator(){const frequency={value:0};return {frequency,type:'sine',connect(){},disconnect(){},start(){notes.push(frequency.value);},stop(){stopped++;}};}
    createGain(){return {gain:{setValueAtTime(){},linearRampToValueAtTime(){},exponentialRampToValueAtTime(){}},connect(){},disconnect(){}};}
  }
  const player=new SignalPlayer({storage,Audio,nav:{vibrate:(pattern:any)=>{vibrations.push(pattern);return true;}},quiet:()=>quiet,now:()=>time});
  return {player,storage,notes,vibrations,Audio,setTime:(v:number)=>time=v,setQuiet:(v:boolean)=>quiet=v,stops:()=>stopped};
}
it('defaults off, persists explicit preferences and plays short bounded signals without repeated polling pings',async()=>{
  const f=setup();expect(f.player.emit('complete')).toBe(false);expect(f.notes).toEqual([]);
  await f.player.set('sound',true);await f.player.set('vibration',true);
  expect(f.player.emit('complete')).toBe(true);expect(f.notes).toEqual([523,784]);expect(f.vibrations).toEqual([[30,40,30]]);
  f.setTime(300);expect(f.player.emit('complete')).toBe(false);
  f.setTime(320);expect(f.player.emit('attention')).toBe(true);expect(f.notes.slice(-3)).toEqual([740,740,740]);
  f.setTime(1600);expect(f.player.emit('attention')).toBe(false);
  f.setTime(2000);expect(f.player.emit('attention')).toBe(true);
  const restored=new SignalPlayer({storage:f.storage,Audio:f.Audio,nav:{}});expect(restored.prefs).toEqual({sound:true,vibration:true});expect(restored.context).toBeNull();
});
it('does not emit or replay signals during dictation and can stop a tone already playing',async()=>{
  const f=setup();await f.player.set('sound',true);await f.player.set('vibration',true);
  f.player.emit('complete');const before=f.stops();f.player.silence();expect(f.stops()).toBeGreaterThan(before);
  f.setQuiet(true);f.setTime(2000);expect(f.player.emit('attention')).toBe(false);expect(await f.player.test()).toBe(false);
  const events=new SignalEvents();events.observe(snapshot([]));expect(events.observe(snapshot([message('done',2)]))).toBe('complete');
  f.setQuiet(false);expect(events.observe(snapshot([message('done',2)]))).toBeNull();expect(f.notes).toHaveLength(2);
});
it('does not hide a failed preference write after successfully unlocking audio',async()=>{
  const f=setup(),player=new SignalPlayer({storage:{getItem:()=>null,setItem:()=>{throw Error('quota');}},Audio:f.Audio,nav:{}});
  await player.set('sound',true);expect(player.context?.state).toBe('running');expect(player.hint()).toMatch(/браузер не сохранил/);
});
it('reports unsupported vibration or suspended audio honestly, without auto-resuming on a notification',async()=>{
  let resumes=0;
  class Blocked {state='suspended';async resume(){resumes++;throw Error('autoplay blocked');}}
  const f=setup(),player=new SignalPlayer({storage:f.storage,Audio:Blocked,nav:{}});
  await player.set('sound',true);expect(resumes).toBe(1);expect(player.emit('complete')).toBe(false);expect(resumes).toBe(1);
  expect(player.hint()).toMatch(/Вибрация недоступна/);expect(player.hint()).toMatch(/Проверить/);
});
