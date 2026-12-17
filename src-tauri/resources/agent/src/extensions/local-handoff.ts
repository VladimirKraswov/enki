import {createHash} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import type {Runtime} from '../core/runtime.ts';
import {isReadOnlyOrigin} from '../protocol.ts';

type Host=Pick<Runtime,'catalog'|'config'|'db'|'queue'|'ledger'>;
const normalize=(s:string)=>s.trim().toLowerCase().replace(/[\s_-]+/g,' ');
export function enqueueLocal(host:Host,owner:string,lookup:string,digest:string,title:string,id:string,text:string){
  if(host.config.host!=='local')throw Error('Нужен локальный Runtime. На другое устройство ничего не отправлено.');
  if(!text.trim()||text.length>16000||(!id&&!title))throw Error('Нужны текст и точный ID или название чата.');
  // Never let a delegated turn start a cycle through another existing chat.
  if(host.db.get(`SELECT 1 FROM commands WHERE session_id=? AND source='queue' AND source_id GLOB 'handoff-*'
      AND state IN ('accepted','dispatching','running')`,owner))throw Error('Повторное делегирование полученной задачи запрещено.');
  const matches=id?[host.catalog.get(id)]:host.catalog.all().filter(s=>!s.archived&&normalize(s.title)===normalize(title));
  if(matches.length>1)throw Error('Найдено несколько чатов. Уточните точный ID. Ничего не отправлено.');
  const target=matches[0];
  if(!target||target.archived||isReadOnlyOrigin(target.origin)||(title&&normalize(target.title)!==normalize(title)))throw Error('Активный локальный чат не найден. Ничего не отправлено.');
  if(target.id===owner)throw Error('Нельзя передать задачу самому себе.');
  if(target.workshop)throw Error('Для Мастерской используйте отдельную команду workshop.');
  if(!target.model)throw Error('В чате получателя не выбрана модель.');
  const queue=host.queue.state(target.id);
  if(!queue.armed&&queue.items.length)throw Error('Очередь приостановлена. Ничего не отправлено.');
  const item='handoff-'+createHash('sha256').update(lookup).digest('hex').slice(0,48);
  const link={child:target.id,digest,item,command:null};
  host.queue.enqueue(target.id,target.directory,{id:item,text,parts:[],model:target.model},()=>{
    host.db.run('INSERT INTO meta(key,value) VALUES(?,?)',lookup,JSON.stringify(link));
  });
  return link;
}

export function ticket(host:Host,session:string,item:string){
  const q=host.queue.state(session), index=q.items.findIndex(i=>i.id===item);
  const row=host.db.get("SELECT id FROM commands WHERE session_id=? AND source='queue' AND source_id=? ORDER BY created DESC,rowid DESC LIMIT 1",session,item);
  const receipt=typeof row?.id==='string'?host.ledger.get(row.id):null;
  const state=index>=0&&!q.armed?'paused':receipt?.state??(index>=0?'queued':'unconfirmed');
  return {state,commandID:receipt?.id??null,position:index>=0?index+1:null,entryID:receipt?.entryId??null};
}

// Verify dispatch, not model completion. A parent can itself hold a model lease.
export async function verifyLocal(host:Host,sessionID:string,item:string,signal?:AbortSignal){
  let current=ticket(host,sessionID,item);
  for(let i=0;i<15&&['accepted','dispatching'].includes(current.state);i++){
    await delay(100,undefined,{signal});
    current=ticket(host,sessionID,item);
  }
  const details={sessionID,...current,
    note:'queued/accepted/dispatching — ожидает; running — запущено; completed — ход завершён, не гарантия результата. paused — очередь остановлена. Проверяйте status с исходным requestKey, не отправляйте заново.'};
  return {content:[{type:'text' as const,text:JSON.stringify(details)}],details};
}
