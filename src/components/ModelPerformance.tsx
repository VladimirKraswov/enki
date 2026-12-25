import type {PerformanceStats} from '../state/performance';

const fmt=(n:number,places=1)=>n.toLocaleString('ru-RU',{maximumFractionDigits:places});
const value=(n:number|undefined,suffix:string,places=1)=>n===undefined?'—':`${fmt(n,places)}${suffix}`;
function Row({label,text,hint}:{label:string;text:string;hint?:string}){
  return <div className="kv" title={hint}><span>{label}</span><b>{text}</b></div>;
}
export function ModelPerformance({data={},speed,live}:{data?:PerformanceStats;speed:string;live?:boolean}){
  const {ttft,prefill,fresh,reused,accepted,proposed,used,total,load,watts,temp}=data;
  return <div className="model-metrics">
    <section>
      <Row label="Prefill" text={value(prefill,' ток/с',0)} hint="Новые входные токены за время до первого токена без очереди сервера. Оценка, включая накладные расходы."/>
      <Row label={live?'Decode · сейчас':speed?'Decode · последний':'Decode'} text={speed||'—'} hint="Выходные токены после первого, включая рассуждения. ≈ — предварительная оценка по символам."/>
      <Row label="Первый токен" text={value(ttft,' с',3)} hint="Время до первого токена на сервере, включая очередь и рассуждения до первой выдачи."/>
    </section>
    <section>
      <Row label="Повторно использовано" text={value(reused,'%',1)} hint="Доля входных токенов из кэша этого запроса"/>
      <Row label="Новых входных токенов" text={value(fresh,'',0)}/>
      <Row label="DFlash · принято" text={accepted!==undefined&&proposed?`${fmt(accepted)} / ${proposed}`:'—'} hint="Среднее число принятых черновых токенов за шаг без дополнительного токена основной модели"/>
    </section>
    <section>
      <div className="metrics-caption">RTX 5090 · последний замер во время ответа</div>
      <Row label="Видеопамять" text={used!==undefined&&total?`${fmt(used/1024)} / ${fmt(total/1024)} ГиБ`:'—'}/>
      <Row label="Загрузка GPU" text={value(load,'%')}/>
      <Row label="Мощность" text={value(watts,' Вт',0)}/>
      <Row label="Температура" text={value(temp,' °C')}/>
    </section>
    {ttft===undefined&&<div className="metrics-caption">Статистика запроса появится после ответа движка.</div>}
  </div>;
}
