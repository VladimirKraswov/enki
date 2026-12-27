import type { GenerationSample } from '../state/performance';
export function GenerationStats({sample:s}:{sample:GenerationSample}){
  const n=(v:number)=>v.toLocaleString('ru-RU');
  const measured=s.output>0 && s.reasoning>0 && s.reasoning<=s.output;
  return <div className="model-metrics">
    <strong>Последний запрос</strong>
    <div className="kv"><span>Выход / лимит</span><b>{s.output?n(s.output):'—'} / {s.cap?n(s.cap):'—'}</b></div>
    {s.output>0 && s.cap>0 && <div className="kv"><span>Использовано</span><b>{(100*s.output/s.cap).toLocaleString('ru-RU',{maximumFractionDigits:1})}%</b></div>}
    <div className="kv"><span>Рассуждения</span><b>{measured?n(s.reasoning):'—'}</b></div>
    <div className="kv"><span>Ответ и вызовы</span><b>{measured?n(s.output-s.reasoning):'—'}</b></div>
    <strong>За задание</strong>
    <div className="kv"><span>Запросы / обрывы</span><b>{s.calls} / {s.limits}</b></div>
    <div className="kv"><span>Повторы запросов</span><b>{s.retries}</b></div>
    <div className="kv"><span>Признаки цикла</span><b>{s.repeats}</b></div>
    <div className="kv"><span>Время к последнему событию</span><b>{n(Math.round(s.elapsed/1000))} с</b></div>
    {s.stopped && <strong>Остановлено защитой от повторов</strong>}
  </div>;
}
