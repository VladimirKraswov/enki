// Scoped adapter over the one Runtime scheduler. Snapshots contain metadata,
// not 50 potentially large rule texts. Editing reads one exact timer on demand.
import {createHash} from 'node:crypto';
import type {Runtime} from '../core/runtime.ts';
import {isReadOnlyOrigin,type ScheduleDTO} from '../protocol.ts';
import type {RemoteCommand} from './sync.ts';
import type {SchedulePatch} from '../schedule/scheduler.ts';
import {MAX_MINUTES} from '../schedule/validation.ts';

export function scheduleRevision(t:ScheduleDTO):string {
  return createHash('sha256').update(JSON.stringify([t.id,t.directory,t.sessionID,t.title,t.prompt,t.minutes,t.mode,t.runAt??null,t.model.providerID,t.model.modelID,t.model.variant??null,t.followChat??null,t.enabled])).digest('hex');
}
export function scheduleSummary(t:ScheduleDTO) {
  return {id:t.id,title:t.title,minutes:t.minutes,mode:t.mode,enabled:t.enabled,nextAt:t.nextAt,lastAt:t.lastAt,state:t.state,detail:t.detail,revision:scheduleRevision(t)};
}
export function remoteScheduleCommand(runtime:Runtime,command:RemoteCommand):unknown {
  const record=command.session && runtime.catalog.get(command.session);
  if(!record)throw Error('Чат не найден.');
  const p=command.payload;
  const task=runtime.scheduler.list({sessionID:record.id}).tasks.find(t=>t.id===p.id);
  if(!task)throw Error('Таймер не найден в этом чате.');
  if(command.kind==='schedule.read')return {task:{...task,revision:scheduleRevision(task)}};
  if(p.expected!==scheduleRevision(task))throw Error('Таймер изменён. Откройте его заново перед изменением или удалением.');
  if(command.kind==='schedule.remove')return {removed:runtime.scheduler.remove(task.id)?task.id:null};
  if(task.directory!==record.directory)throw Error('Папка таймера больше не совпадает с папкой чата. Можно посмотреть правила или удалить таймер.');
  if(isReadOnlyOrigin(record.origin))throw Error('Архив доступен только для чтения.');
  if(command.kind==='schedule.toggle'){
    if(typeof p.enabled!=='boolean')throw Error('Укажите состояние таймера.');
    return {summary:scheduleSummary(p.enabled===task.enabled?task:runtime.scheduler.toggle(task.id,p.enabled))};
  }
  if(command.kind!=='schedule.update')throw Error('Неизвестная операция с таймером.');
  const input=p.patch;
  if(!input || typeof input!=='object' || Array.isArray(input))throw Error('Некорректные изменения таймера.');
  const values=input as Record<string,unknown>,patch:SchedulePatch={};
  if(Object.keys(values).some(k=>!['title','prompt','minutes','mode','runAt'].includes(k)))throw Error('Эти параметры таймера нельзя менять удалённо.');
  for(const key of ['title','prompt'] as const)if(values[key]!==undefined){
    const value=values[key];if(typeof value!=='string' || !value.trim() || value.length>(key==='title'?120:20000))throw Error('Проверьте название и правила таймера.');patch[key]=value;
  }
  if(values.minutes!==undefined){if(typeof values.minutes!=='number' || !Number.isInteger(values.minutes) || values.minutes<1 || values.minutes>MAX_MINUTES)throw Error('Интервал: от 1 минуты до 7 дней.');patch.minutes=values.minutes;}
  if(values.mode!==undefined){if(values.mode!=='once' && values.mode!=='repeat')throw Error('Некорректный режим таймера.');patch.mode=values.mode;}
  if(values.runAt!==undefined){
    const at=values.runAt;if(at!==null && (typeof at!=='number' || !Number.isFinite(at) || at<=Date.now() || at>Date.now()+MAX_MINUTES*60000))throw Error('Выберите будущее время в пределах 7 дней.');patch.runAt=at as number|null;
  }
  for(const key of Object.keys(patch) as (keyof SchedulePatch)[])if((patch[key]??undefined)===task[key])delete patch[key];
  return {summary:scheduleSummary(Object.keys(patch).length?runtime.scheduler.update(task.id,patch):task)};
}
