import {SelectMenu} from './SelectMenu';
import type {HubRoute} from '../models/hub';

interface Option { providerID:string; modelID:string; label:string; detail?:string; section?:string }
export function ResidentChoice({selected, mismatch, models, choose, disabled}: {
  selected:{providerID:string;modelID:string}; mismatch:{target:string;active?:HubRoute;activity?:string}; models:Option[];
  choose:(provider:string,model:string)=>void; disabled:boolean;
}) {
  const same=(a:Option,b:typeof selected)=>a.providerID===b.providerID&&a.modelID===b.modelID;
  const current=models.find(m=>same(m,selected))?.label??selected.modelID;
  const active=mismatch.active && models.find(m=>same(m,mismatch.active!));
  const loaded=mismatch.target==='unloaded'?'модель выгружена':mismatch.target==='comfyui'?'ComfyUI (генерация изображений)':active?.label??mismatch.target;
  return <div className="resident-choice" role="group" aria-label="Выбор модели для чата">
    <div role="status">Сейчас на видеокарте: <strong>{loaded}</strong>. {mismatch.activity && `${mismatch.activity}. `}Загрузить <strong>{current}</strong> обратно?</div>
    <div className="btn-row">
      <button type="button" className="btn small" disabled={disabled} onClick={()=>choose(selected.providerID,selected.modelID)}>Да, загрузить</button>
      {active && <button type="button" className="btn small" disabled={disabled} onClick={()=>choose(active.providerID,active.modelID)}>Перейти на {active.label}</button>}
      <SelectMenu label="Нет, выбрать другую" disabled={disabled} value="" fallbackLabel="Нет, выбрать другую"
        options={models.filter(m=>!same(m,selected)).map(m=>({...m,value:`${m.providerID}/${m.modelID}`}))}
        onChange={v=>{const m=models.find(o=>`${o.providerID}/${o.modelID}`===v);if(m)choose(m.providerID,m.modelID);}}/>
    </div>
  </div>;
}
