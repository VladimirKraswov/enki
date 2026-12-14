import { useEffect, useRef, useState } from 'react';
import { useImageVisibility } from '../images/preview';
import type { GeneratedImage, MotionClip } from '../images/results';

const names = { idle:'Ожидание',walk:'Шаг',run:'Бег',jump:'Отрыв',fall:'Падение',land:'Приземление' };
export default function MotionPreview({image,clip,load,open}:{image:GeneratedImage;clip:MotionClip;load:(image:GeneratedImage)=>Promise<Blob>;open:()=>void}) {
  const root=useRef<HTMLDivElement>(null);
  const visible=useImageVisibility(root);
  const [src,setSrc]=useState(''),[error,setError]=useState(false),[retry,setRetry]=useState(0);
  const [frame,setFrame]=useState(0),[fps,setFps]=useState(clip.fps),[playing,setPlaying]=useState(false);
  const {frames,size,loop}=clip;
  useEffect(()=>{
    let url='',disposed=false;
    if(!visible){setPlaying(false);setSrc('');return;}
    void load(image).then(async blob=>{
      if(disposed)return;
      const img=new Image();url=URL.createObjectURL(blob);img.src=url;await img.decode();
      if(img.naturalWidth!==size*frames||img.naturalHeight!==size)throw Error('size');
      if(!disposed)setSrc(url);
    }).catch(()=>{if(!disposed)setError(true);});
    return ()=>{disposed=true;if(url)URL.revokeObjectURL(url);};
  },[image.url,visible,retry,frames,size,load]);
  useEffect(()=>{
    if(!playing||!visible||!src)return;
    if(!loop&&frame===frames-1){setPlaying(false);return;}
    const timer=window.setTimeout(()=>setFrame(n=>(n+1)%frames),1000/fps);
    return ()=>clearTimeout(timer);
  },[fps,frame,playing,frames,loop,visible,src]);
  const step=(n:number)=>{setPlaying(false);setFrame((n+frames)%frames);};
  return <div ref={root} className="motion-player">
    <strong>{names[clip.motion]} · {size} px</strong>
    <button type="button" className="motion-frame" onClick={open} aria-label={`Открыть ленту ${image.name}`}>
      {src && <img src={src} alt="" style={{width:`${frames*100}%`,transform:`translateX(${-frame*100/frames}%)`}}/>}
      {!src && !error && <span className="image-skeleton-shimmer"/>}
    </button>
    {error ? <button className="btn small" onClick={()=>{setError(false);setRetry(n=>n+1);}}>Повторить загрузку</button> : <>
      <div className="motion-controls">
        <button className="btn small" aria-label="Предыдущий кадр" onClick={()=>step(frame-1)}>‹</button>
        <button className="btn small" disabled={!src} onClick={()=>{if(!playing&&frame===frames-1)setFrame(0);setPlaying(!playing);}}>{playing?'Пауза':'Пуск'}</button>
        <button className="btn small" aria-label="Следующий кадр" onClick={()=>step(frame+1)}>›</button>
        <span>{frame+1}/{frames}</span>
      </div>
      <input type="range" min={0} max={frames-1} value={frame} aria-label="Кадр" onChange={e=>step(+e.target.value)}/>
      <label>{fps} FPS <input type="range" min={2} max={30} value={fps} aria-label="Частота кадров" onChange={e=>setFps(+e.target.value)}/></label>
    </>}
    <details><summary>{clip.warnings.length?`Замечания · ${clip.warnings.length}`:'Параметры ленты'}</summary>
      <small>{loop?'Цикл':'Один проход'} · {frames*size} × {size}<br/>Опора: {clip.anchor.join(', ')}<br/>{clip.warnings.join(' · ')||'Границы и смена кадров без замечаний. Оцените движение визуально.'}</small>
    </details>
  </div>;
}
