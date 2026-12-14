import {useEffect,useState} from 'react';
import {store} from '../state/store';
import type {HarnessProfile,ProfileTarget} from '../agent/runtime/client';

const choices={
  instructions:['Инструкции',{compact:'Краткие',full:'Полные'}],
  context:['Рабочая история',{adaptive:'Сокращать повторы',original:'Без сокращения повторов'}],
  tools:['Инструменты',{compact:'Краткая диагностика и контроль повторов',full:'Стандартный вывод SDK'}],
  memory:['Память проекта',{relevant:'По теме запроса',off:'Не подсказывать уроки'}],
  hints:['Навыки и MCP',{yes:'Предлагать по задаче',no:'Только каталог'}],
  precision:['Точность исполнения',{on:'Проверять ограничения, правку и формат',off:'Без дополнительного контроля'}],
  review:['Проверка результата',{standard:'Обычная',guided:'Сценарий и замечания',strict:'Сценарий и выборочное ревью'}],
} as const;
export function HarnessSettings({providerID,modelID}:ProfileTarget){
  const target={providerID,modelID};
  const [saved,setSaved]=useState<HarnessProfile|null>();
  const [draft,setDraft]=useState<HarnessProfile>(target);
  const [busy,setBusy]=useState(false),[note,setNote]=useState(''),[error,setError]=useState('');
  const [client]=useState(()=>store.client);
  useEffect(()=>{
    let current=true;
    if(typeof client.settings!=='function')return;
    void client.settings().then(s=>{
      if(!current||store.client!==client)return;
      const p=s.harnessProfiles?.find(row=>row.providerID===providerID&&row.modelID===modelID)??null;
      setSaved(p);setDraft(p??{providerID,modelID});
    }).catch(()=>{if(current)setError('Не удалось прочитать профиль.');});
    return ()=>{current=false;};
  },[client,providerID,modelID]);
  const update=(field:string,value:unknown)=>{setNote('');setError('');setDraft(before=>({...before,[field]:value}));};
  const save=async(reset:boolean)=>{
    if(saved===undefined||busy)return;
    if(client!==store.client){setError('Подключение изменилось. Откройте настройки заново.');return;}
    setBusy(true);setError('');setNote('');
    try{
      const settings=await client.saveHarness(target,saved,reset?null:draft);
      if(client!==store.client)return;
      const next=settings.harnessProfiles?.find(row=>row.providerID===providerID&&row.modelID===modelID)??null;
      setDraft(next??target);setSaved(next);setNote(reset?'Восстановлены настройки по умолчанию.':'Профиль сохранён.');
    }catch(e){setError(e instanceof Error?e.message:'Профиль не сохранён.');}finally{setBusy(false);}
  };
  const invalid=draft.threshold!==undefined&&(!Number.isInteger(draft.threshold)||draft.threshold<30||draft.threshold>95);
  return <details className="harness-options">
    <summary>Профиль агента · {saved?'свой':'по умолчанию'}</summary>
    <fieldset disabled={busy||saved===undefined}>
      <legend>Поведение выбранной модели</legend>
      <p>Не меняет модель чата, маршрут или права доступа. Поведение меняется со следующего запроса, порог — при следующем расчёте контекста.</p>
      <div className="btn-row"><button type="button" className="btn" onClick={()=>{setNote('');setDraft({...draft,instructions:'compact',context:'adaptive',tools:'compact',memory:'relevant',review:'guided',hints:true});}}>Усиленный профиль</button></div>
      {(Object.keys(choices) as (keyof typeof choices)[]).map(field=>{
        const [label,options]=choices[field],value=draft[field];
        return <label key={field}>{label}<select aria-label={label} value={typeof value==='boolean'?value?'yes':'no':value??''} onChange={e=>update(field,!e.target.value?undefined:field==='hints'?e.target.value==='yes':e.target.value)}>
          <option value="">По умолчанию</option>
          {Object.entries(options).map(([id,title])=><option value={id} key={id}>{title}</option>)}
        </select></label>;
      })}
      <p>Контроль точности по умолчанию включён для локальной Qwen Flash Next. Для исправления формата возможен один дополнительный ответ без инструментов.</p>
      {draft.review==='strict'&&<p>При риске или расхождении возможен один дополнительный ответ той же модели без действий. Это расходует токены.</p>}
      <label>Порог сжатия, %<input aria-label="Порог сжатия, %" type="number" min={30} max={95} step={1} placeholder="Наследовать" value={draft.threshold??''} onChange={e=>update('threshold',e.target.value?Number(e.target.value):undefined)}/></label>
      <p>От 30 до 95%. Резерв ответа может снизить фактический порог.</p>
      <label>Дополнительная инструкция<textarea aria-label="Дополнительная инструкция" rows={3} maxLength={800} value={draft.note??''} onChange={e=>update('note',e.target.value||undefined)}/></label>
      <p>Для всех проектов этого компьютера. Текст передаётся выбранной модели. Не указывайте секреты.</p>
      <div className="btn-row"><button type="button" className="btn primary" disabled={invalid} onClick={()=>void save(false)}>Сохранить профиль</button><button type="button" className="btn" onClick={()=>void save(true)}>Сбросить профиль</button></div>
    </fieldset>
    {(error||invalid)&&<p role="alert">{error||'Нужно целое число от 30 до 95.'}</p>}
    {note&&<p role="status">{note}</p>}
  </details>;
}
