import {useEffect,useRef,useState} from 'react';
import {capabilityNative,invalidateCapabilities} from '../capabilities/integration';
import {SettingHelp} from './SettingHelp';
import type {ReactNode} from 'react';
function SettingField({title,description,children}:{title:string;description:string;children:ReactNode}){return <div className="setting-row"><div className="setting-label"><div className="setting-field-heading"><span>{title}</span><SettingHelp topic={title} description={description}/></div></div><div className="setting-control">{children}</div></div>}
interface Config{enabled:boolean;endpoint:string;default_model?:string}
interface ModelInfo{id:string;title?:string;modes?:string[];qualities?:string[]}
interface Progress{phase?:string;step?:number;steps?:number;percent?:number;eta_seconds?:number}
interface WarmJob{id:string;state:string;model?:string;progress?:Progress;error?:{code?:string;message?:string}}
interface Health{status?:string;model?:{title?:string;steps?:number};models?:ModelInfo[];defaults?:Record<string,string>;engine?:{name?:string;device?:string|null;vram_free_mib?:number};queue?:{pending?:number;running?:number}}
interface Loaded{settings:Config;hasKey:boolean}
import { failureText, generatorDegraded, generatorUnreachable } from "../ui/failure";
const TERMINAL=new Set(['completed','failed','cancelled']);
const modeLabel=(modes?:string[])=>modes?.includes('image-edit')?'рисунок и правка':'только рисунок';
function endpointOrigin(value?:string){try{return value?new URL(value).origin:null}catch{return null}}
type GeneratorStatus = {kind:'unknown'|'checking'|'ready'|'degraded'|'down';text:string};
function generatorStatus(v:Health):GeneratorStatus{
 const queue=(v.queue?.pending??0)+(v.queue?.running??0);
 if(v.status==='ready')return {kind:'ready',text:''};
 if(v.status==='degraded')return {kind:'degraded',text:failureText(generatorDegraded(queue))};
 return {kind:'unknown',text:'Сервис ответил, но не подтвердил готовность генератора.'};
}

export default function ImageGenerationSettings({onDirtyChange}:{onDirtyChange?:(dirty:boolean)=>void}){
 const [saved,setSaved]=useState<Loaded|null>(null),[draft,setDraft]=useState<Config|null>(null),[key,setKey]=useState(''),[replaceKey,setReplace]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');
 const [models,setModels]=useState<ModelInfo[]>([]),[warm,setWarm]=useState<WarmJob|null>(null),[warmError,setWarmError]=useState('');
 // The status and model list describe the saved connection, not a draft URL/key.
 const [genStatus,setGenStatus]=useState<GeneratorStatus>({kind:'unknown',text:''});
 const probeVersion=useRef(0);
 const usesSavedConnection=draft?.endpoint===saved?.settings.endpoint&&!replaceKey;
 const otherServer=!!draft&&!!saved&&endpointOrigin(draft.endpoint)!==endpointOrigin(saved.settings.endpoint);
 const dirty=!!draft&&(JSON.stringify(draft)!==JSON.stringify(saved?.settings)||replaceKey);
 useEffect(()=>{onDirtyChange?.(dirty);return()=>onDirtyChange?.(false)},[dirty,onDirtyChange]);
 useEffect(()=>{let current=true;void capabilityNative<Loaded>('image_settings',{settings:null,apiKey:null}).then(v=>{if(current){setSaved(v);setDraft(v.settings)}}).catch(e=>{if(current)setError(String(e))});return()=>{current=false}},[]);
 // The model list comes from the service itself, never from a hardcoded copy.
 useEffect(()=>{
  const version=++probeVersion.current;
  setModels([]);
  if(!saved?.settings.enabled||!saved.hasKey){setGenStatus({kind:'unknown',text:''});return}
  setGenStatus({kind:'checking',text:'Проверяем сохранённое подключение…'});
  void capabilityNative<Health>('image_probe',{settings:saved.settings,apiKey:null}).then(v=>{
   if(probeVersion.current!==version)return;
   setModels(Array.isArray(v.models)?v.models:[]);setGenStatus(generatorStatus(v));
  }).catch(e=>{if(probeVersion.current===version)setGenStatus({kind:'down',text:failureText(generatorUnreachable(saved.settings.endpoint,String(e)))})});
  return()=>{++probeVersion.current};
 },[saved]);
 // Progress of a model switch: poll its warm-up job until it reaches a terminal state.
 useEffect(()=>{
  if(!warm||TERMINAL.has(warm.state))return;
  const id=warm.id;let current=true;
  const tick=async()=>{try{const v=await capabilityNative<WarmJob>('image_job',{jobId:id});if(!current)return;setWarm(v);
   if(v.state==='completed')setNotice(`Модель готова: ${models.find(m=>m.id===v.model)?.title??v.model??''}. Следующая генерация не будет ждать загрузку.`);
   if(v.state==='failed')setWarmError(v.error?.message||'Не удалось загрузить модель');
  }catch(e){if(current)setWarmError(String(e))}};
  const timer=setInterval(()=>void tick(),1000);
  void tick();
  return()=>{current=false;clearInterval(timer)};
 },[warm?.id,TERMINAL.has(warm?.state??'')]);
 const probe=async()=>{
  if(!draft||(otherServer&&(!replaceKey||!key)))return;
  const version=usesSavedConnection&&saved?.settings.enabled&&saved.hasKey?++probeVersion.current:null;
  const updatesSaved=()=>version!==null&&version===probeVersion.current;
  const label=usesSavedConnection?'Сохранённое подключение':'Черновик подключения';
  setBusy(true);setError('');setNotice('');
  if(version!==null)setGenStatus({kind:'checking',text:'Проверяем сохранённое подключение…'});
  try{
   const v=await capabilityNative<Health>('image_probe',{settings:draft,apiKey:replaceKey?key:null});
   const listed=Array.isArray(v.models)?v.models:[];
   const state=generatorStatus(v);
   if(updatesSaved()){setModels(listed);setGenStatus(state)}
   const titles=listed.map(m=>m.title??m.id).join(', ');
   const device=v.engine?.device;
   const free=v.engine?.vram_free_mib;
   const queue=(v.queue?.pending??0)+(v.queue?.running??0);
   setNotice(`${label} (${draft.endpoint}): ${state.kind==='ready'?`сервис отвечает. Модели: ${titles||v.model?.title||'—'}${device?`; ${device}`:''}${typeof free==='number'?`; свободно ${free} МиБ видеопамяти`:''}${queue?`; в очереди ${queue}`:''}. Проверка не запускала генерацию.`:state.text}`);
  }catch(e){
   const text=failureText(generatorUnreachable(draft.endpoint,String(e)));
   if(updatesSaved()){setModels([]);setGenStatus({kind:'down',text})}
   if(!updatesSaved())setError(`${label}: ${text}`);
  }finally{setBusy(false)}
 };
 const field=(name:keyof Config,value:string|boolean)=>setDraft(d=>d?{...d,[name]:value}:d);
 const save=async()=>{if(!draft)return;setBusy(true);setError('');setNotice('');try{const v=await capabilityNative<Loaded>('image_settings',{settings:draft,apiKey:replaceKey?key:null});setSaved(v);setDraft(v.settings);setKey('');setReplace(false);invalidateCapabilities();setNotice('Сохранено. Новые вызовы используют эту модель и этот API. После смены ключа переподключите «Генерация изображений» в общих инструментах, когда агент закончит работу.')}catch(e){setError(String(e))}finally{setBusy(false)}};
 const switchModel=async()=>{if(!draft)return;const model=draft.default_model;if(!model)return;setBusy(true);setError('');setWarmError('');setNotice('');try{const job=await capabilityNative<WarmJob>('image_model_warm',{model});setWarm({...job,model:job.model??model})}catch(e){setWarmError(String(e))}finally{setBusy(false)}};
 const warmPercent=warm?.progress?.percent;
 const warmActive=!!warm&&!TERMINAL.has(warm.state);
 const selectedTitle=models.find(m=>m.id===draft?.default_model)?.title;
 return <section className="setting-group image-generation-settings" aria-label="Генерация изображений"><h2>Генерация изображений</h2><p>Рисунки, наборы иконок и перерисовка вложений через сервис изображений Хаба на Tesla V100. Хаб — единственный посредник: агент обращается к нему, Хаб ставит задачу ComfyUI, отдаёт реальный прогресс по шагам, отмену и готовые PNG. Задания выполняются в общей очереди; максимум две попытки на одну просьбу.</p>{draft&&<div className="setting-card">
 <SettingField title="Включить генерацию" description="Разрешает инструментам обращаться к сервису только по запросу агента. Сохранение настроек само по себе не создаёт изображений."><input type="checkbox" aria-label="Включить генерацию" checked={draft.enabled} onChange={e=>field('enabled',e.target.checked)}/></SettingField>
 <SettingField title="URL генератора" description="Базовый адрес сервиса изображений Хаба (обычно заканчивается на /api/images). HTTPS для внешнего сервера; HTTP разрешён для частной локальной сети."><input aria-label="URL генератора" value={draft.endpoint} onChange={e=>field('endpoint',e.target.value)} spellCheck={false}/></SettingField>
 <SettingField title="Ключ генератора" description="Хранится в приватном профиле Enki на этом устройстве и не попадает в подсказки агента. Пустое поле при замене удаляет сохранённый ключ."><label><input type="checkbox" checked={replaceKey} onChange={e=>setReplace(e.target.checked)}/> Заменить ключ {saved?.hasKey?'(сохранён)':'(не задан)'}</label>{replaceKey&&<input aria-label="API-ключ генератора" type="password" autoComplete="off" value={key} onChange={e=>setKey(e.target.value)}/>}</SettingField>
 <SettingField title="Модель" description={models.length?`Список берётся у сервиса. ${selectedTitle??'—'}: ${modeLabel(models.find(m=>m.id===draft.default_model)?.modes)}. «Переключить» загружает веса в видеопамять заранее — видно прогресс, и первая генерация не ждёт загрузку.`:'Список моделей появится, когда сервис ответит: включите генерацию, задайте ключ и нажмите «Проверить соединение».'}>{models.length?<><select aria-label="Модель генерации" value={draft.default_model??''} onChange={e=>field('default_model',e.target.value)}><option value="">По умолчанию для режима</option>{models.map(m=><option key={m.id} value={m.id}>{m.title??m.id}{m.modes?.includes('image-edit')?' — рисунок и правка':' — только рисунок'}</option>)}</select><button className="btn" disabled={busy||warmActive||!usesSavedConnection||!draft.default_model} onClick={()=>void switchModel()}>{warmActive?'Переключение…':'Переключить сейчас'}</button></>:<span className="setting-hint">Модели не загружены</span>}{warm&&<div className="image-job-bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={typeof warmPercent==='number'?warmPercent:undefined} aria-label="Переключение модели">{typeof warmPercent==='number'&&<span style={{width:`${Math.max(0,Math.min(100,warmPercent))}%`}}/>}</div>}{warm&&<p role="status">{TERMINAL.has(warm.state)?(warm.state==='completed'?'Готово.':'Переключение остановлено.'):`Загрузка модели: ${warm.progress?.phase??'подготовка'}${typeof warmPercent==='number'?` · ${warmPercent}%`:''}${typeof warm.progress?.eta_seconds==='number'?` · ~${warm.progress.eta_seconds} с`:''}`}</p>}{warmError&&<p role="alert" className="settings-inline-error">{warmError}</p>}</SettingField>
 {genStatus.text&&<p className={genStatus.kind==='checking'?'setting-hint':'settings-warning'} role="status">{!usesSavedConnection&&genStatus.kind!=='checking'?'Сохранённое подключение: ':''}{genStatus.text}</p>}
 {otherServer&&<p className="setting-hint" role="status">Для проверки другого сервера выберите «Заменить ключ» и введите его ключ. Прежний ключ не отправляется.</p>}
 <div className="settings-actions"><button className="btn" disabled={busy||(otherServer&&(!replaceKey||!key))} onClick={()=>void probe()}>Проверить соединение</button><button className="btn" disabled={!dirty||busy} onClick={()=>{setDraft(saved!.settings);setKey('');setReplace(false)}}>Отменить изменения</button><button className="btn primary" disabled={!dirty||busy||(otherServer&&saved?.hasKey&&!replaceKey)} onClick={()=>void save()}>{busy?'Сохранение…':'Сохранить генератор'}</button></div></div>}
 <p>Когда просите нарисовать, агент ставит задачу, показывает прогресс по шагам и возвращает готовые PNG; файлы сохраняются в рабочей папке чата в .enki/generated-images. Для правки по исходнику агент отправляет реальные пиксели вложения или прошлого результата и инструкцию, что изменить. Размеры: стороны 256–1536, кратны 16, до 1 048 576 пикселей, для одного кадра из текста в fast — до 1 572 864 (1536 × 1024). Для прозрачного PNG можно попросить отделить объект без перерисовки. Набор — до 8 изображений. Если текущая модель умеет видеть изображения, она может проверить результат через инструмент; проверка без Vision не имитируется.</p>{error&&<p role="alert" className="settings-inline-error">{error}</p>}{notice&&<p role="status">{notice}</p>}</section>
}
