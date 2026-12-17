import { useEffect, useState } from 'react';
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
  if(enabled===null)return null;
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
