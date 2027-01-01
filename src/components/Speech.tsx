import {useEffect, useState, useSyncExternalStore, type RefObject} from 'react';
import {createPortal} from 'react-dom';
import {speak, speechStatus, stopSpeech, subscribeSpeech} from '../voice/tts';
import {CopyButton} from './CopyButton';

export function Speaker({id,text,selected=false}:{id:string;text:string;selected?:boolean}) {
  const playing=useSyncExternalStore(subscribeSpeech,()=>{const s=speechStatus();return s?.id===id && s.phase!=='error';});
  const title=playing?'Остановить озвучивание':selected?'Озвучить выделенное':'Озвучить ответ';
  return <button type="button" className="message-action" title={title} aria-label={title} onClick={()=>playing?stopSpeech():void speak(id,text)}>
    <svg width="17" height="17" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      {playing?<rect x="5" y="5" width="14" height="14" rx="2" fill="currentColor"/>:<path d="M3 9h4l5-4v14l-5-4H3z M16 8a6 6 0 0 1 0 8 M19 5a10 10 0 0 1 0 14"/>}
    </svg>{selected && <span>{playing?'Стоп':'Озвучить'}</span>}
  </button>;
}

export function SpeechActions({content}:{content:RefObject<HTMLDivElement|null>}) {
  const [selection,setSelection]=useState<{text:string;left:number;top:number}|null>(null);
  const state=useSyncExternalStore(subscribeSpeech,speechStatus);
  useEffect(()=>{
    const clear=()=>setSelection(null);
    function change(){
      const s=window.getSelection();
      if(!s || s.isCollapsed || !s.rangeCount || !content.current?.contains(s.anchorNode) || !content.current.contains(s.focusNode))return clear();
      const text=s.toString().trim();if(!text)return clear();
      const box=s.getRangeAt(0).getBoundingClientRect();
      if(!box.width||box.bottom<0||box.top>innerHeight)return clear();
      const left=Math.max(6,Math.min(innerWidth-226,box.left+box.width/2-110));
      setSelection({text,left,top:box.top>54?box.top-49:Math.min(innerHeight-48,box.bottom+5)});
    }
    function key(e:KeyboardEvent){if(e.key==='Escape')clear();}
    document.addEventListener('selectionchange',change);
    document.addEventListener('keydown',key);
    window.addEventListener('scroll',clear,true);window.addEventListener('resize',clear);
    return ()=>{
      document.removeEventListener('selectionchange',change);document.removeEventListener('keydown',key);
      window.removeEventListener('scroll',clear,true);window.removeEventListener('resize',clear);
      if(speechStatus()?.id.startsWith('chat:'))stopSpeech();
    };
  },[content]);
  return <>
    {selection && createPortal(<div className="speech-selection" role="group" aria-label="Выделенный текст" style={{left:selection.left,top:selection.top}} onMouseDown={e=>e.preventDefault()}>
      <CopyButton text={selection.text} label="Копировать выделенное"/><Speaker id="chat:selection" text={selection.text} selected/>
    </div>,document.body)}
    {state?.id.startsWith('chat:') && <div className="speech-status"><span role="status">{state.error??(state.phase==='loading'?'Подготовка речи…':'Озвучивание')}</span><button className="btn ghost small" onClick={stopSpeech}>{state.error?'Закрыть':'Стоп'}</button></div>}
  </>;
}
