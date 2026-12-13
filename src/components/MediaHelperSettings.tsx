import {useEffect,useState} from 'react';
import {enabled,fileModules,moduleIds} from '../attachments/modules';
import type {FileOptions,ModuleId} from '../attachments/modules';
import {capabilityNative} from '../capabilities/integration';

interface Settings { enabled: boolean; port: number; ffmpeg: string; frameMode: 'auto' | 'off'; frameIntervalSec: number; maxFrames: number; chunkSeconds: number }
interface Status { running: boolean; healthy: boolean; endpoint: string; ffmpeg: string | null; version: string; message: string }
interface Loaded { settings: Settings; status: Status }

function Field({title,description,children}:{title:string;description:string;children:React.ReactNode}){
  return <div className="setting-row"><div className="setting-label"><div className="setting-field-heading"><span>{title}</span></div><p>{description}</p></div><div className="setting-control">{children}</div></div>;
}

/** Local media helper: audio and video are unpacked on this laptop with ffmpeg,
 * never uploaded. This screen owns its process, its ffmpeg and its frame policy. */
export default function MediaHelperSettings({onDirtyChange,options,onOption}:{onDirtyChange?:(dirty:boolean)=>void;options?:FileOptions;onOption?:(id:ModuleId,value:boolean)=>void}){
  const [loaded,setLoaded]=useState<Loaded|null>(null),[draft,setDraft]=useState<Settings|null>(null);
  const [busy,setBusy]=useState(''),[error,setError]=useState(''),[notice,setNotice]=useState(''),[installing,setInstalling]=useState(false);
  const dirty=!!draft&&!!loaded&&JSON.stringify(draft)!==JSON.stringify(loaded.settings);
  useEffect(()=>{onDirtyChange?.(dirty);return()=>onDirtyChange?.(false)},[dirty,onDirtyChange]);
  const load=async()=>{try{const value=await capabilityNative<Loaded>('media_helper_status',{});setLoaded(value);setDraft(value.settings)}catch(problem){setError(String(problem))}};
  useEffect(()=>{let live=true;void capabilityNative<Loaded>('media_helper_settings',{settings:null}).then(value=>{if(live){setLoaded(value);setDraft(value.settings)}}).catch(problem=>{if(live)setError(String(problem))});return()=>{live=false}},[]);
  function field<K extends keyof Settings>(name: K, value: Settings[K]) {
    setDraft(current => current ? { ...current, [name]: value } : current);
  }
  const run=async(label:string,command:string,args:Record<string,unknown>= {})=>{
    setBusy(label);setError('');setNotice('');
    try{const value=await capabilityNative<Loaded>(command,args);setLoaded(value);setDraft(value.settings);setNotice(value.status.message);
      if(value.status.healthy)setNotice(`Помощник работает на ${value.status.endpoint}${value.status.ffmpeg?`, ffmpeg ${value.status.ffmpeg}`:''}.`);
    }catch(problem){setError(String(problem))}finally{setBusy('')}
  };
  const save=async()=>{
    if(!draft)return;setBusy('save');setError('');setNotice('');
    try{const value=await capabilityNative<Loaded>('media_helper_settings',{settings:draft});setLoaded(value);setDraft(value.settings);
      setNotice('Сохранено. При следующем запуске помощник использует эти параметры.');
    }catch(problem){setError(String(problem))}finally{setBusy('')}
  };
  const install=async()=>{
    setInstalling(true);setError('');setNotice('');
    try{const result=await capabilityNative<{path?:string;version?:string;message?:string;how?:string}>('media_helper_install_ffmpeg',{});
      setNotice(result.message ?? `ffmpeg установлен: ${result.version ?? ''}`.trim());
      await load();
    }catch(problem){setError(String(problem))}finally{setInstalling(false)}
  };
  const status=loaded?.status;
  return <section className="setting-group media-helper-settings" aria-label="Файлы и медиа">
    <h2>Файлы и медиа</h2>
    <p>Модули вложений · изменения сохраняются сразу для следующих отправок. Уже подготовленные сообщения в очереди не меняются.</p>
    {moduleIds.map(id=>{
      const item=fileModules[id];
      return <div className="setting-card" key={id}>
        <Field title={item.title} description={item.description}>
          <label><input type="checkbox" checked={enabled(options,id)} disabled={!onOption} onChange={e=>onOption?.(id,e.target.checked)}/> {item.option}</label>
        </Field>
      </div>;
    })}
    <h3>Локальный помощник FFmpeg</h3>
    <p>Извлекает кадры и звук на устройстве. Сервис распознавания речи (ASR) может быть внешним. Отдельный «Разбор аудио и видео» работает независимо.</p>
    {draft&&<div className="setting-card">
      <Field title="Обрабатывать аудио и видео" description="Когда включено, локальный помощник запускается вместе с Enki и принимает файлы на 127.0.0.1.">
        <input type="checkbox" aria-label="Обрабатывать аудио и видео" checked={draft.enabled} onChange={event=>field('enabled',event.target.checked)}/>
      </Field>
      <Field title="Состояние" description={status?.message ?? 'Проверка не выполнялась.'}>
        <span>{status?.healthy?`Работает · ${status.endpoint} · версия ${status.version}`:status?.running?'Процесс запущен, но не отвечает':'Остановлен'}</span>
      </Field>
      <Field title="ffmpeg" description="Не входит в состав Enki: устанавливается здесь, из Homebrew или готовой сборки. Без ffmpeg видео и аудио не разобрать.">
        <span>{status?.ffmpeg?`Найден: ${status.ffmpeg}`:'Не найден'}</span>
        <input aria-label="Путь к ffmpeg" placeholder="Путь к ffmpeg (необязательно)" value={draft.ffmpeg} onChange={event=>field('ffmpeg',event.target.value)} spellCheck={false}/>
        <button className="btn" disabled={installing||!!busy} onClick={()=>void install()}>{installing?'Установка…':'Установить ffmpeg'}</button>
      </Field>
      <Field title="Кадры из видео" description="«Только звук» — для встреч и разговоров: кадры не извлекаются, уходит лишь расшифровка. Задай этот режим и для видео, где картинка ничего не добавляет.">
        <select aria-label="Режим кадров" value={draft.frameMode} onChange={event=>field('frameMode',event.target.value as Settings['frameMode'])}>
          <option value="auto">Автоматически: кадры и звук</option>
          <option value="off">Только звук</option>
        </select>
      </Field>
      <Field title="Как часто брать кадр" description="Один кадр на столько секунд; общее число ограничено следующим полем.">
        <input aria-label="Интервал кадров" type="number" min={2} max={600} value={draft.frameIntervalSec} onChange={event=>field('frameIntervalSec',Number(event.target.value)||0)}/>
      </Field>
      <Field title="Сколько кадров максимум" description="Больше кадров — подробнее описание и больше изображений в запросе. 0 отключает кадры полностью.">
        <input aria-label="Максимум кадров" type="number" min={0} max={40} value={draft.maxFrames} onChange={event=>field('maxFrames',Number(event.target.value)||0)}/>
      </Field>
      <Field title="Кусок аудио для распознавания" description="Файл режется на такие куски: короткие быстрее загружаются и реже падают при распознавании.">
        <input aria-label="Длина куска аудио" type="number" min={10} max={900} value={draft.chunkSeconds} onChange={event=>field('chunkSeconds',Number(event.target.value)||0)}/>
      </Field>
      <div className="settings-actions">
        <button className="btn" disabled={!!busy} onClick={()=>void run('start','media_helper_start')}>{busy==='start'?'Запуск…':'Запустить помощника'}</button>
        <button className="btn" disabled={!!busy} onClick={()=>void run('stop','media_helper_stop')}>Остановить</button>
        <button className="btn" disabled={!!busy} onClick={()=>void run('check','media_helper_status')}>Проверить</button>
        <button className="btn primary" disabled={!dirty||!!busy} onClick={()=>void save()}>{busy==='save'?'Сохранение…':'Сохранить'}</button>
      </div>
    </div>}
    <p>Для видео помощник отдаёт кадры с таймкодами и звук, разбитый на куски; распознавание идёт через сервис диктовки, поэтому расшифровка появляется с метками времени. Если в ответе нужна только суть разговора, скажи «только звук» — кадры не будут сделаны.</p>
    {error&&<p role="alert" className="settings-inline-error">{error}</p>}{notice&&<p role="status">{notice}</p>}
  </section>;
}
