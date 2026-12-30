import { useEffect, useState } from 'react';
import { store } from '../state/store';
import type { ProviderUsage } from '../../src-tauri/resources/agent/src/models/usage';

const names = new Map([['kz-codex','Codex'],['hub-grok','Grok'],['deepseek','DeepSeek'],['kimi-coding','Kimi Code']]);
export const hasQuota = (id?: string) => !!id && names.has(id);
const money = new Intl.NumberFormat('ru-RU',{minimumFractionDigits:2,maximumFractionDigits:2});
const date = new Intl.DateTimeFormat('ru-RU',{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'});
export function timeLeft(ms:number) {
  if (ms <= 0) return 'Время сброса прошло';
  const minutes = Math.ceil(ms / 60000), hours = Math.floor(minutes/60), days = Math.floor(hours/24);
  return 'через ' + [days && `${days} д`,hours%24 && `${hours%24} ч`,!days && minutes%60 && `${minutes%60} мин`].filter(Boolean).join(' ');
}

// Mounted only for an open popover, keyed by session + provider + model.
export function ProviderQuota({provider,model}:{provider:string;model:string}) {
  const client = store.client;
  const [reload,setReload] = useState(0);
  const [now,setNow] = useState(Date.now);
  const [data,setData] = useState<ProviderUsage | null | undefined>();
  useEffect(()=>{
    const controller = new AbortController();
    setData(undefined);
    void client.providerUsage(provider,model,controller.signal).then(value=>{
      if (!controller.signal.aborted) { setNow(Date.now()); setData(value); }
    }).catch(()=>{ if (!controller.signal.aborted) setData(null); });
    return ()=>controller.abort();
  },[client,provider,model,reload]);
  useEffect(()=>{
    if (!data || data.balance) return;
    const timer = window.setInterval(()=>setNow(Date.now()), 15000);
    return ()=>window.clearInterval(timer);
  },[data]);
  const balance = data?.balance;
  return <section className="provider-quota" aria-label="Лимиты и баланс">
    <div className="kv"><strong>{names.get(provider)} · {provider==='deepseek'?'Баланс':'Лимиты'}</strong>
      <button className="btn small ghost" disabled={data===undefined} onClick={()=>setReload(n=>n+1)}>Обновить</button></div>
    {data===undefined ? <span role="status">Запрашиваю данные…</span> : !data ? <span role="status">Провайдер не предоставил данные. Попробуйте обновить.</span> : balance ? <>
      {!balance.available && <b>API недоступен</b>}
      {balance.entries.map(item=><div key={item.currency}>
        <div className="kv"><span>Остаток</span><b>{money.format(item.total)} {item.currency}</b></div>
        <div className="quota-note">Пополнения: {money.format(item.toppedUp)} · Бонусы: {money.format(item.granted)}</div>
      </div>)}
    </> : <>
      {([['5 часов',data.limit5h],['Неделя',data.limit7d],['Месяц · код',data.monthCode],['Месяц',data.monthTotal]] as const).map(([label,q])=>{
        if (!q) return null;
        const at=q.resetAt ? Date.parse(q.resetAt) : null;
        const remaining=(1-q.usedRatio)*100;
        const expired=at!==null && at<=now;
        return <div key={label} className="quota-window">
          <div className="kv"><span>{label}</span><b>{expired?'Обновите данные':`Осталось ${remaining>0&&remaining<0.1?'<0,1':remaining.toLocaleString('ru-RU',{maximumFractionDigits:1})}%`}</b></div>
          {!expired && <meter min={0} max={100} low={10} high={25} optimum={100} value={remaining} aria-label={`Остаток · ${label}`}/>}
          <div className="quota-note">{at===null?'Срок сброса не указан':expired?timeLeft(at-now):`Сброс ${date.format(at)} · ${timeLeft(at-now)}`}</div>
        </div>;
      })}
      {provider==='hub-grok'||provider==='kz-codex' ? (!data.limit5h || !data.limit7d) && <div className="quota-note">Нет данных: {[!data.limit5h && '5 часов',!data.limit7d && 'неделя'].filter(Boolean).join(', ')}</div> : null}
    </>}
  </section>;
}
