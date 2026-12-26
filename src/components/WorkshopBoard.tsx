import {useEffect,useState} from 'react';
import {request} from '../hub/client';

type Entry={seq:number;device:string;session:string;name:string;state:string;since:number;task:string;reply:string};
type Board={device:string;lock:Entry|null;history:Entry[];letters?:{created:number;text:string}[]};
const states:Record<string,string>={running:'В работе',completed:'Ход завершён',waiting:'Ожидание',expired:'Связь потеряна',rejected:'Не принято',cancelled:'Остановлено',failed:'Ошибка'};
export function useWorkshopBoard(session?:string){
  const [snapshot,set]=useState<{session:string;board?:Board}>();
  useEffect(()=>{
    if(!session)return;
    let closed=false,timer:number;
    const poll=async()=>{
      try{
        const board=await request<Board>('workshop/board?session='+encodeURIComponent(session));
        if(!Array.isArray(board?.history))throw Error();
        if(!closed)set({session,board});
      }catch{if(!closed)set({session});}
      if(!closed)timer=window.setTimeout(poll,document.hidden?15000:4000);
    };
    void poll();return ()=>{closed=true;window.clearTimeout(timer);};
  },[session]);
  const current=session&&snapshot?.session===session?snapshot:undefined;
  const board=current?.board, lock=board?.lock;
  return {board,failed:!!current&&!board,blocked:!!lock&&(lock.device!==board?.device||lock.session!==session)};
}
export function WorkshopBoard({board,failed,blocked}:ReturnType<typeof useWorkshopBoard>){
  const mail=board?.letters??[];
  return <details className="shared-workshop">
    <summary style={{color:blocked||failed?'var(--warn)':undefined}}>Общая Мастерская · {failed?'нет связи с Hub':!board?'подключение…':board.lock?`${board.lock.name} работает${blocked?' · отправка приостановлена':''}`:'свободна'}{mail.length>0?' · Есть письма':''}</summary>
    <div style={{maxHeight:'min(30vh,280px)',overflow:'auto',overflowWrap:'anywhere'}}>
      {mail.map((m,i)=><details key={`${m.created}-${i}`}><summary>Письмо · {new Date(m.created).toLocaleString('ru-RU')} · без запуска</summary><div style={{whiteSpace:'pre-wrap'}}>{m.text}</div></details>)}
      <small>Последние 30 ходов с подключённых устройств. Задания и ответы могут быть сокращены. История не запускает работу.</small>
      {board?.history.map(row=><section key={row.seq} style={{padding:'8px 0',borderTop:'1px solid var(--border)'}}>
        <strong>{row.name} · {states[row.state]??row.state}</strong> · {new Date(row.since).toLocaleString('ru-RU')}
        <div style={{whiteSpace:'pre-wrap'}}>{row.task||'Без текста'}</div>
        {row.reply&&<div style={{whiteSpace:'pre-wrap',marginTop:6}}>{row.reply}</div>}
      </section>)}
    </div>
  </details>;
}
