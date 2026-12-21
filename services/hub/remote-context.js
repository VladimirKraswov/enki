/* Current context, never a sum of historical turns. Read-only browser projection. */
const positive = value => typeof value==='number' && Number.isFinite(value) && value>0 ? value : null;
const count = value => typeof value==='number' && Number.isFinite(value) && value>=0 ? value : null;
export function contextInfo(detail, overview, session) {
  const ref=detail?.info?.model || session?.model;
  const model=overview?.providers?.all?.find(provider=>provider.id===ref?.providerID)?.models?.[ref?.id || ref?.modelID];
  const limit=positive(detail?.context?.contextWindow) || positive(model?.limit?.context);
  let used=null,source='unknown';
  if(detail?.context) { used=count(detail.context.tokens);source='runtime'; }
  else {
    // The last response is the measured working context; older replies must
    // not be accumulated or used after a model switch or summary boundary.
    const latest=[...(detail?.messages || [])].reverse().find(message=>{const t=message.info?.tokens;return message.info?.role==='assistant' && t && [t.total,t.input,t.output,t.cache?.read,t.cache?.write].some(value=>positive(value)!==null);});
    if(latest && ref && !latest.info.summary && (!latest.info.modelID || latest.info.modelID===(ref.id || ref.modelID)) && (!latest.info.providerID || latest.info.providerID===ref.providerID)) {
      const t=latest.info.tokens;
      used=positive(t.total) || count((t.input || 0)+(t.output || 0)+(t.cache?.read || 0)+(t.cache?.write || 0)); source='measured';
    }
  }
  const percent=limit && used!==null?Math.min(100,Math.max(0,Math.round(used/limit*100))):null;
  const threshold=model?.limit?.context===limit ? positive(model?.limit?.budget?.triggerTokens) : null;
  return {used,limit,percent,source,warning:used!==null && threshold!==null && used>=threshold};
}
export function renderContext({button,arc,label,body,detail,overview,session,stale}) {
  const value=contextInfo(detail,overview,session), n=value=>value===null?'—':value.toLocaleString('ru-RU');
  const title=`Контекст: ${n(value.used)} / ${n(value.limit)} токенов${value.percent===null?'':` · ${value.percent}%`}${stale?' · сохранённые данные':''}`;
  button.title=title;button.setAttribute('aria-label',title);button.classList.toggle('context-warning',value.warning);
  button.classList.toggle('context-unknown',value.percent===null);
  arc.setAttribute('stroke-dasharray',`${(value.percent || 0)*.5655} 56.55`);
  label.textContent=value.percent===null?'—':`${value.percent}%`;
  body.textContent=`Использовано: ${n(value.used)}\nОкно модели: ${n(value.limit)}\n${value.percent===null?'Данные заполнения пока недоступны.':`Заполнено: ${value.percent}%`}`+
    (value.source==='measured'?'\nПо последнему измеренному ответу модели.':'')+(stale?'\nНет свежего снимка компьютера.':'');
}
