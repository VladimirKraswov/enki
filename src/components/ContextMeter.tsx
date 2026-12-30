import { useEffect, useRef, useState } from 'react';
import { hasQuota, ProviderQuota } from './ProviderQuota';
import { GenerationStats } from './GenerationStats';
import { ModelPerformance } from './ModelPerformance';
import { FloatingPopover } from './FloatingPopover';
import { store, useAppState } from '../state/store';

const n = (value: number | null) => value === null ? '—' : value.toLocaleString('ru-RU');
function ResetContext({ sessionId, disabled, close }: { sessionId: string; disabled: boolean; close: () => void }) {
  const [confirm, setConfirm] = useState(false);
  return confirm ? <div role="group" aria-label="Подтверждение сброса">
    <p>Переписка останется в этом чате, но модель больше не увидит прежние сообщения. Сброс выполняется без обращения к модели.</p>
    <div className="btn-row">
      <button className="btn small" onClick={() => setConfirm(false)}>Отмена</button>
      <button className="btn small" disabled={disabled} onClick={() => {
        close(); void store.compactSession(sessionId, 'context.reset');
      }}>Подтвердить сброс</button>
    </div>
  </div> : <button className="btn small" disabled={disabled} onClick={() => setConfirm(true)}>Сбросить контекст</button>;
}
export function ContextMeter({blocked=false}:{blocked?:boolean}={}) {
  const ref = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const { activeSessionId, ui } = useAppState();
  const c = store.contextInfo(), choice = store.getModelChoice();
  const rate=activeSessionId && choice ? store.decodeRate(activeSessionId,choice.providerID,choice.modelID):undefined;
  const glimmer=choice?.providerID==='local-glimmer'&&choice.modelID==='muse-glimmer-1.5-30b-nvfp4';
  const data=activeSessionId&&glimmer?store.modelPerformance(activeSessionId,choice.providerID,choice.modelID):undefined;
  const generation=open&&activeSessionId&&choice?store.generationSample(activeSessionId,choice.providerID,choice.modelID):undefined;
  const quota = choice && hasQuota(choice.providerID) && (!activeSessionId || store.engineIdFor(activeSessionId)==='pi');
  const [,refresh]=useState(0);
  const expires=rate?.expires;
  useEffect(()=>{
    if(!expires)return;
    const timer=window.setTimeout(()=>refresh(n=>n+1),Math.max(0,expires-Date.now())+1);
    return ()=>window.clearTimeout(timer);
  },[expires]);
  const live=rate?.estimated&&!c.compacting?`≈${rate.tps.toLocaleString('ru-RU')} ток/с`:'';
  const last=rate&&!rate.estimated?rate.tps:undefined;
  const speed=live||(last!==undefined?`${last.toLocaleString('ru-RU',{maximumFractionDigits:1})} ток/с`:'');
  const historical=!live&&speed&&choice?.providerID.startsWith('local-')?`Последняя: ${speed}`:'';
  const fallback = c.source === 'fallback' || (choice && store.modelInfo(choice.providerID, choice.modelID)?.limit?.contextIsDefault);
  const origin = c.source === 'profile' ? 'Профиль' : c.source === 'catalog' ? 'Каталог' : fallback ? 'Резервное окно' : 'Контекст';
  const budgetHint = c.limit && c.auto ? `${origin}: ${n(c.limit)} · Резерв: ${n(c.reserve)} · Порог: ${n(c.threshold)}` : origin;
  const title = `Контекст: ${n(c.used)} / ${n(c.limit)} токенов${fallback ? ' (резервное окно)' : ''}`;
  return <div className="context-meter">
    <button ref={ref} className="context-trigger" aria-label={live||historical?`${title} · ${live||historical}`:title} title={title}
      aria-expanded={open} aria-haspopup="dialog" onClick={() => setOpen(!open)}>
      <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
        <circle cx="12" cy="12" r="9" fill="none" stroke="var(--border)" strokeWidth="2.5"/>
        <circle cx="12" cy="12" r="9" fill="none" strokeWidth="2.5" transform="rotate(-90 12 12)"
          stroke={c.limit && c.used !== null && c.used >= c.threshold ? 'var(--warn)' : 'currentColor'}
          strokeDasharray={`${c.percent * 0.5655} 56.55`}/>
      </svg>
      <span>{c.compacting ? 'Сжатие…' : c.used === null || !c.limit ? 'Контекст' : `${c.percent}%`}</span>
      {live && <span className="decode-rate" aria-label={`Генерация: ${live}`}>{live}</span>}
      {historical && <span className="decode-last" title="Скорость предыдущей генерации, не текущая нагрузка">{historical}</span>}
    </button>
    {open && <FloatingPopover anchor={ref.current} width={glimmer||generation||quota?360:300} className={glimmer||generation?'context-popover glimmer-metrics':'context-popover'} role="dialog"
      label="Контекст диалога" onClose={() => setOpen(false)}>
      {glimmer&&<strong>Производительность Glimmer 1.5</strong>}
      <div className="kv"><span>{fallback ? 'Резервное окно' : 'Контекст'}</span><b>{n(c.used)} / {n(c.limit)}</b></div>
      {glimmer?<>
        <div className="kv"><span>Заполнение</span><b>{c.used===null||!c.limit?'—':`${c.percent}%`}</b></div>
        <ModelPerformance data={data} speed={speed} live={!!live}/>
      </>:speed && <div className="kv"><span>{live?'Сейчас · оценка':'Последняя генерация'}</span><b>{speed}</b></div>}
      {quota && <ProviderQuota key={JSON.stringify([activeSessionId,choice.providerID,choice.modelID])} provider={choice.providerID} model={choice.modelID}/>}
      {generation && <GenerationStats sample={generation}/>}
      <div className="kv" title={budgetHint}><span>Автосжатие</span><b>{!c.auto ? 'Выключено' : c.limit ? `при ${Math.round(c.threshold / c.limit * 100)}%` : 'Включено'}</b></div>
      <div className="btn-row">
        {store.conversation().capabilities.compaction && <button className="btn small"
          disabled={blocked || !activeSessionId || store.isRunning() || c.compacting}
          title={store.isRunning() ? 'Дождитесь завершения ответа' : 'Создать выжимку, сохранив переписку'}
          onClick={() => activeSessionId && void store.compactSession(activeSessionId)}>Сжать сейчас</button>}
        <button className="btn small" onClick={() => { setOpen(false); store.setUi({settingsOpen:true, openModelContext:true}); }}>Настройки</button>
      </div>
      {activeSessionId && store.conversation().capabilities.compaction && <div className="btn-row">
        <ResetContext key={activeSessionId} sessionId={activeSessionId} disabled={blocked || store.isRunning() || !!ui?.sending} close={() => setOpen(false)} />
      </div>}
    </FloatingPopover>}
  </div>;
}
