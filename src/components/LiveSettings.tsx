import { useEffect, useState } from 'react';
import {inputKey,selectedInput} from '../voice/microphone';
import type { AsrSettings } from '../voice/asr';
import { liveAvailable, liveKey, supportsLive } from '../voice/live';

export default function LiveSettings({settings}:{settings:AsrSettings}) {
  const [enabled,setEnabled]=useState<boolean|null>(null);
  const [error,setError]=useState(false);
  useEffect(()=>{
    let active=true;
    void liveAvailable().then(ok=>{
      if (ok && active) setEnabled(localStorage.getItem(liveKey)==='1');
    }).catch(()=>{ if (active) setError(true); });
    return ()=>{active=false;};
  },[]);
  if(error)return <p role="alert">Не удалось сохранить режим диктовки на устройстве.</p>;
  return <><InputSelection/>{enabled!==null && <PreviewSetting settings={settings} enabled={enabled} setEnabled={setEnabled} setError={setError}/>}</>;
}

function InputSelection(){
  const [inputs,setInputs]=useState<MediaDeviceInfo[]>([]);
  const [id,setId]=useState(selectedInput);
  const [error,setError]=useState('');
  useEffect(()=>{
    const media=navigator.mediaDevices;
    if(!media?.enumerateDevices)return;
    let active=true;
    const load=()=>void media.enumerateDevices().then(devices=>{
      if(active)setInputs(devices.filter(d=>d.kind==='audioinput' && d.deviceId && d.deviceId!=='default' && d.deviceId!=='communications'));
    }).catch(()=>{if(active)setError('Не удалось получить список микрофонов.');});
    load();media.addEventListener?.('devicechange',load);
    return ()=>{active=false;media.removeEventListener?.('devicechange',load);};
  },[]);
  return <section className="setting-group" aria-label="Вход диктовки"><h2>Микрофон</h2>
    <div className="setting-card"><label className="setting-row"><span className="setting-label">
      <b>Источник звука</b><br/><small>{inputs.length?'Если гарнитура пропускает начало фраз, выберите встроенный микрофон. Звук останется в наушниках.':'После разрешения записи здесь появятся доступные устройства.'}</small></span>
      <span className="setting-control"><select aria-label="Микрофон диктовки" value={id} onChange={e=>{
        try {localStorage.setItem(inputKey,e.target.value);setId(e.target.value);setError('');} catch {setError('Не удалось сохранить выбор микрофона.');}
      }}><option value="">Системный вход</option>
      {id && !inputs.some(d=>d.deviceId===id) && <option value={id}>Выбранный вход недоступен</option>}
      {inputs.map((d,i)=><option key={d.deviceId} value={d.deviceId}>{d.label||`Микрофон ${i+1}`}</option>)}
      </select></span></label></div>{error && <p role="alert">{error}</p>}</section>;
}

function PreviewSetting({settings,enabled,setEnabled,setError}:{settings:AsrSettings;enabled:boolean;setEnabled:(on:boolean)=>void;setError:(on:boolean)=>void}){
  const available=supportsLive(settings);
  return <section className="setting-group" aria-label="Режим диктовки">
    <h2>Режим диктовки</h2>
    <div className="setting-card"><label className="setting-row">
      <span className="setting-label"><b>GigaAM · в реальном времени</b><br/>
        <small>{available?'Фиолетовый текст уточняется, после паузы его можно править. Режим действует со следующей записи только на этом устройстве.':'Нужны стандартный сервер GigaAM и русский язык.'}</small>
      </span>
      <span className="setting-control"><input type="checkbox" aria-label="GigaAM в реальном времени" disabled={!available} checked={enabled && available} onChange={e=>{
        try { localStorage.setItem(liveKey,e.target.checked?'1':'0');setEnabled(e.target.checked); }
        catch { setError(true); }
      }}/></span>
    </label></div>
  </section>;
}
