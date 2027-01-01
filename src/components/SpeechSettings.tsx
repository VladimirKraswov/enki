import {useEffect,useState,useSyncExternalStore} from 'react';
import {readLexicon,saveLexicon} from '../voice/pronunciation';
import {options, saveSpeech, speak, speechStatus, stopSpeech, subscribeSpeech, voices, type SpeechOptions} from '../voice/tts';

export default function SpeechSettings(){
  const [value,setValue]=useState(options);
  const [error,setError]=useState('');
  const [dictionary,setDictionary]=useState(readLexicon);
  const [sample,setSample]=useState('Привет! Это Enki. Загрузка CPU составляет 32%. Как звучит мой голос?');
  const [notice,setNotice]=useState('');
  const status=useSyncExternalStore(subscribeSpeech,speechStatus);
  const preview=status?.id==='preview' && status.phase!=='error';
  useEffect(()=>()=>{if(speechStatus()?.id==='preview')stopSpeech();},[]);
  function update(next:SpeechOptions){
    stopSpeech();
    try {saveSpeech(next);setValue(next);setError('');} catch {setError('Не удалось сохранить настройки на устройстве.');}
  }
  return <section className="setting-group" aria-label="Синтез речи"><h2>Чтение сообщений</h2><div className="setting-card">
    <label className="setting-row"><span className="setting-label">Синтезатор</span><span className="setting-control"><select value={value.engine} onChange={e=>{
      const engine=e.target.value as SpeechOptions['engine'];update({...value,engine,voice:Object.keys(voices[engine])[0]});
    }}><option value="silero">Silero 5.6</option><option value="rhvoice">RHVoice</option></select></span></label>
    <label className="setting-row"><span className="setting-label">Голос</span><span className="setting-control"><select value={value.voice} onChange={e=>update({...value,voice:e.target.value})}>{Object.entries(voices[value.engine]).map(([id,name])=><option key={id} value={id}>{name}</option>)}</select></span></label>
    <label className="setting-row"><span className="setting-label">Скорость</span><span className="setting-control"><select value={value.rate} onChange={e=>update({...value,rate:Number(e.target.value)})}>{[75,90,100,110,125,150].map(rate=><option key={rate} value={rate}>{rate}%</option>)}</select></span></label>
    <label className="setting-row"><span className="setting-label">Словарь произношения<br/>Слово = как читать, по одной замене на строку.</span><textarea rows={4} maxLength={6000} placeholder="Enki = Энки" value={dictionary} onChange={e=>{setDictionary(e.target.value);setNotice('');}}/></label>
    <div className="setting-row"><button className="btn" onClick={()=>{try{saveLexicon(dictionary);setNotice('Словарь сохранён');}catch(e){setNotice(e instanceof Error?e.message:'Не удалось сохранить');}}}>Сохранить словарь</button><span role="status">{notice}</span></div>
    <label className="setting-row"><span className="setting-label">Фраза для проверки</span><textarea rows={3} maxLength={600} value={sample} onChange={e=>setSample(e.target.value)}/></label>
    <div className="setting-row"><button className="btn" disabled={!preview&&!sample.trim()} onClick={()=>preview?stopSpeech():void speak('preview',sample,value)}>{preview?'Остановить':'Послушать пример'}</button></div>
    {(error||status?.id==='preview'&&status.error)&&<p role="alert">{error||status?.error}</p>}
  </div><p className="settings-intro">Выбор сохраняется только на этом устройстве. По нажатию на динамик текст отправляется по фразам на домашний сервер CPU Inference по локальной сети (HTTP). Для чтения фрагмента выделите его в чате и нажмите «Озвучить».</p></section>;
}
