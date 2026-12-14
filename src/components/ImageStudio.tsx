import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { geometry, isSheet, keyPixels, rgb, sample, stride, visibleBounds, type Layout } from '../images/studio';
import { OriginalExport } from './AttachmentViewer';
import type { GeneratedImage } from '../images/results';

function canvas(w: number, h: number) {
  const el = document.createElement('canvas'); el.width = w; el.height = h;
  const ctx = el.getContext('2d', {willReadFrequently:true});
  if (!ctx) throw Error('Canvas');
  return ctx;
}
const sizes = [16,24,32,48,64,96,128,256,512,1024,1536,2048];
type Output = {url:string; blob:Blob; width:number; height:number; cleared:number};
export default function ImageStudio({ image, load, close }: { image:GeneratedImage; load:()=>Promise<Blob>; close:()=>void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [trim,setTrim] = useState(true);
  const [hip,setHip] = useState(68), [split,setSplit] = useState(50);
  const [source,setSource] = useState<ImageData>(), [error,setError] = useState('');
  const [layout,setLayout] = useState<Layout>('fit'), [side,setSide] = useState(512);
  const [background,setBackground] = useState('#ffffff'), [alpha,setAlpha] = useState(false);
  const [paint,setPaint] = useState(false), [from,setFrom] = useState('#ff8000'), [to,setTo] = useState('#ff0088');
  const [tolerance,setTolerance] = useState(96), [output,setOutput] = useState<Output>();
  const [pick,setPick] = useState<'background'|'paint'>(), [play,setPlay] = useState(false);
  useEffect(() => {
    const el = dialog.current!; el.showModal(); let stopped = false;
    void load().then(async blob => {
      if (stopped) return;
      const original = await createImageBitmap(blob);
      try {
        if (stopped) return;
        const {width,height} = original; const size = Math.max(width,height);
        geometry(width,height,size,'fit');
        const ctx = canvas(width,height); ctx.drawImage(original,0,0);
        const pixels = ctx.getImageData(0,0,width,height);
        setSource(pixels); setSide(size); setBackground(sample(pixels.data,0));
      } finally { original.close(); }
    }).catch(() => { if (!stopped) setError('Не удалось прочитать оригинал. Закройте студию и повторите.'); });
    return () => { stopped = true; el.close(); };
  },[image.url]);
  useEffect(() => {
    if (!source) return;
    let stopped = false, url = '';
    setOutput(undefined); setError('');
    const timer = window.setTimeout(() => {
      try {
        const {width,height} = source;
        const pixels = new ImageData(new Uint8ClampedArray(source.data),width,height);
        const cleared = !pick && alpha ? keyPixels(pixels.data,rgb(background),tolerance) : 0;
        if (!pick && paint) keyPixels(pixels.data,rgb(from),tolerance,rgb(to));
        const crop = !pick && trim && layout !== 'fit' ? visibleBounds(pixels.data,width,height) : {left:0,top:0,width,height};
        if (!crop) return setError('Объект не виден. Уменьшите допуск или отключите обрезку.');
        const input = canvas(crop.width,crop.height); input.putImageData(pixels,-crop.left,-crop.top);
        const g = geometry(crop.width,crop.height,pick ? Math.max(width,height) : side,pick ? 'fit' : layout);
        const ctx = canvas(g.width,g.height); ctx.imageSmoothingEnabled = layout !== 'sprite' && layout !== 'bounce';
        ctx.imageSmoothingQuality = 'high';
        if (!pick && layout==='walk') {
          const scaled=canvas(g.w,g.h); scaled.imageSmoothingEnabled=false;
          scaled.drawImage(input.canvas,0,0,g.w,g.h);
          const joint=Math.floor(g.h*hip/100), mid=Math.floor(g.w*split/100);
          g.frames.forEach(({x,y},index)=>{
            ctx.drawImage(scaled.canvas,0,0,g.w,joint,x,y,g.w,joint);
            for(let row=joint;row<g.h;row++){
              const delta=stride(index,Math.min(side, (g.h-joint)*4),(row-joint)/Math.max(1,g.h-joint-1));
              const left=Math.max(0,delta), right=Math.max(0,-delta);
              ctx.drawImage(scaled.canvas,0,row,mid,1,x-Math.round(left*.45),y+row-left,mid,1);
              ctx.drawImage(scaled.canvas,mid,row,g.w-mid,1,x+mid+Math.round(right*.45),y+row-right,g.w-mid,1);
            }
          });
        } else for (const frame of g.frames) ctx.drawImage(input.canvas,frame.x,frame.y,g.w,g.h);
        ctx.canvas.toBlob(blob => {
          if (stopped) return;
          if (!blob) return setError('Не удалось подготовить PNG. Уменьшите размер.');
          url = URL.createObjectURL(blob);
          setOutput({blob,url,width:g.width,height:g.height,cleared});
        },'image/png');
      } catch { setError('Не удалось обработать PNG. Проверьте размер.'); }
    },70);
    return () => { stopped = true; clearTimeout(timer); if (url) URL.revokeObjectURL(url); };
  },[source,side,layout,alpha,background,paint,from,to,tolerance,pick,hip,split,trim]);
  const sheet = isSheet(layout), pixel = sheet || layout === 'sprite';
  const originalSize = source && Math.max(source.width,source.height);
  const file = {key:image.url,url:image.url,name:image.name,mime:'image/png'};
  return createPortal(<dialog ref={dialog} className="asset-studio" aria-label="Студия PNG" onCancel={e=>{e.preventDefault(); close();}}>
    <header><strong>Студия PNG</strong><button type="button" className="btn small" onClick={close}>Закрыть</button></header>
    {error && <p role="alert">{error}</p>}
    {!source && !error && <p role="status">Открываю оригинал…</p>}
    {source && <div className="asset-body">
      <div className="asset-view">
        <div className={'asset-stage'+(pixel?' pixel':'')}>
          {!output ? <span>{error ? 'Нет превью' : 'Подготовка…'}</span> : pick ? <img src={output.url} alt="Выберите цвет на оригинале" style={{cursor:'crosshair'}} onClick={event => {
            const box = event.currentTarget.getBoundingClientRect();
            const x = Math.min(source.width-1,Math.max(0,Math.floor((event.clientX-box.left)*source.width/box.width)));
            const y = Math.min(source.height-1,Math.max(0,Math.floor((event.clientY-box.top)*source.height/box.height)));
            (pick==='paint'?setFrom:setBackground)(sample(source.data,(y*source.width+x)*4)); setPick(undefined);
          }}/> : sheet && play ? <div className="asset-loop" role="img" aria-label="Цикл из четырёх кадров" style={{backgroundImage:`url(${output.url})`}}/> : <img alt="Предпросмотр PNG" src={output.url}/>}
        </div>
        {pick ? <button className="btn small" onClick={()=>setPick(undefined)}>Нажмите на цвет в оригинале · Отмена</button> : <>
          {sheet && <button className="btn small" onClick={()=>setPlay(!play)}>{play?'Остановить и показать ленту':'Проиграть цикл'}</button>}
          {output && <small role="status">{output.width} × {output.height} · PNG{sheet ? ` · 4 кадра по ${side} px` : ''}{alpha && (output.cleared?' · прозрачность':' · цвет не найден')}</small>}
        </>}
      </div>
      <div className="asset-tools">
        <label>Формат<select value={layout} onChange={e=>{
          const next=e.target.value as Layout; setLayout(next); setPlay(false); setPick(undefined);
          setSide(next==='fit'?originalSize!:next==='icon'?256:64);
        }}><option value="fit">Фото · пропорции оригинала</option><option value="icon">Иконка · квадрат</option><option value="sprite">Спрайт · чёткие пиксели</option><option value="bounce">Анимация · покачивание</option><option value="jump">Анимация · прыжок</option><option value="walk">Анимация · шаг</option></select></label>
        {layout==='walk' && <><small>Для персонажа в полный рост на прозрачном фоне. Настройте линию бёдер и границу между ногами.</small>
          <label>Бёдра · {hip}%<input type="range" min="35" max="90" value={hip} onChange={e=>setHip(Number(e.target.value))}/></label>
          <label>Центр · {split}%<input type="range" min="25" max="75" value={split} onChange={e=>setSplit(Number(e.target.value))}/></label></>}
        <label>{layout==='fit'?'Длинная сторона':'Сторона кадра'}<select value={side} onChange={e=>setSide(Number(e.target.value))}>
          {[...new Set([...sizes,originalSize!])].sort((a,b)=>a-b).filter(n=>!sheet||n<=512).map(n=><option key={n} value={n}>{n} px{n===originalSize?' · исходный':''}</option>)}
        </select></label>
        {side>originalSize! && <small>Масштабирование, без новых деталей.</small>}
        {layout!=='fit' && <label><input type="checkbox" checked={trim} onChange={e=>setTrim(e.target.checked)}/> Обрезать прозрачные поля</label>}
        <label><input type="checkbox" checked={alpha} onChange={e=>{setAlpha(e.target.checked);setPick(undefined);}}/> Убрать однотонный фон</label>
        {alpha && <div><input type="color" aria-label="Цвет фона" value={background} onChange={e=>setBackground(e.target.value)}/><button className="btn small" onClick={()=>setPick('background')}>Выбрать фон</button></div>}
        <label><input type="checkbox" checked={paint} onChange={e=>{setPaint(e.target.checked);setPick(undefined);}}/> Заменить цвет</label>
        {paint && <div><input type="color" aria-label="Исходный цвет" value={from} onChange={e=>setFrom(e.target.value)}/>→<input type="color" aria-label="Новый цвет" value={to} onChange={e=>setTo(e.target.value)}/><button className="btn small" onClick={()=>setPick('paint')}>Пипетка</button></div>}
        {(alpha||paint) && <><label>Допуск · {tolerance}<input type="range" min="0" max="220" value={tolerance} onChange={e=>setTolerance(Number(e.target.value))}/></label><small>Меняет все похожие пиксели, в том числе внутри объекта.</small></>}
        {output && !pick && <OriginalExport key={output.url} file={file} data={output} copy/>}
        <small>Локальная копия · оригинал не меняется</small>
      </div>
    </div>}
  </dialog>, document.body);
}
