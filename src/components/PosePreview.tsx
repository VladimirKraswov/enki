import {useEffect,useRef,useState} from 'react';
import type {GeneratedImage} from '../images/results';
import {useImageVisibility} from '../images/preview';

const labels=['Нос','Левый глаз','Правый глаз','Левое ухо','Правое ухо','Левое плечо','Правое плечо','Левый локоть','Правый локоть','Левое запястье','Правое запястье','Левое бедро','Правое бедро','Левое колено','Правое колено','Левый голеностоп','Правый голеностоп'];
const names=['nose','leftEye','rightEye','leftEar','rightEar','leftShoulder','rightShoulder','leftElbow','rightElbow','leftWrist','rightWrist','leftHip','rightHip','leftKnee','rightKnee','leftAnkle','rightAnkle'];
const bones=[[0,1],[0,2],[1,3],[2,4],[5,6],[5,7],[7,9],[6,8],[8,10],[5,11],[6,12],[11,12],[11,13],[13,15],[12,14],[14,16]];
export function validPose(image:GeneratedImage){
  const points=image.pose?.points;
  return Number.isInteger(image.width)&&Number.isInteger(image.height)&&image.width!>0&&image.height!>0&&image.width!<=2048&&image.height!<=2048&&Array.isArray(points)&&points.length===17&&points.every((p,i)=>p&&p.name===names[i]&&Number.isFinite(p.score)&&p.score>=0&&p.score<=1&&Number.isInteger(p.x)&&Number.isInteger(p.y)&&typeof p.valid==='boolean');
}
export default function PosePreview({image,load}:{image:GeneratedImage;load:(image:GeneratedImage)=>Promise<Blob>}){
 const root=useRef<HTMLDivElement>(null),visible=useImageVisibility(root);
 const [url,setUrl]=useState(''),[failed,setFailed]=useState(false),[index,select]=useState(5),[copy,setCopy]=useState('');
 const original=image.pose!.points,[points,setPoints]=useState(original);
 const w=image.width!,h=image.height!;
 useEffect(()=>{if(!visible){setUrl('');return;}let dead=false,src='';void load(image).then(b=>{if(!dead){src=URL.createObjectURL(b);setUrl(src);}}).catch(()=>{if(!dead)setFailed(true);});return()=>{dead=true;if(src)URL.revokeObjectURL(src);};},[image.url,visible,load]);
 const set=(x:number,y:number)=>{setCopy('');setPoints(prev=>prev.map((p,i)=>i!==index?p:{...p,x:Math.max(0,Math.min(w-1,Math.round(x))),y:Math.max(0,Math.min(h-1,Math.round(y))),valid:true,source:'manual'}));};
 const selected=points[index];
 const edits=Object.fromEntries(points.filter(p=>p.source==='manual').map(p=>[p.name,[p.x,p.y]]));
 const changes=JSON.stringify(edits);
 const usable=points.slice(5).every(p=>p.valid)&&[5,6].every(i=>points[i].y<points[i+6].y&&points[i+6].y<points[i+8].y&&points[i+8].y<points[i+10].y);
 return <div ref={root} className="pose-panel">
  <strong>{usable?'Положение тела задано':'Проверьте суставы'} · {points.slice(5).filter(p=>p.valid).length}/12</strong>
  {failed?<span role="alert">Не удалось загрузить PNG</span>:<svg viewBox={`0 0 ${w} ${h}`} aria-label="Разметка скелета" style={{width:'100%',aspectRatio:`${w}/${h}`}} onClick={e=>{const r=e.currentTarget.getBoundingClientRect();if(url)set((e.clientX-r.left)*w/r.width,(e.clientY-r.top)*h/r.height);}}>
   {url&&<image href={url} width={w} height={h}/>}
   {bones.filter(([a,b])=>a>=5||(points[a].valid&&points[b].valid)).map(([a,b])=><line key={`${a}-${b}`} x1={points[a].x} x2={points[b].x} y1={points[a].y} y2={points[b].y} stroke={points[a].valid&&points[b].valid?'#2efadb':'#ff9d20'} strokeDasharray={points[a].valid&&points[b].valid?undefined:'5 5'} strokeWidth="2.5" vectorEffect="non-scaling-stroke"/>)}
   {points.map((p,i)=>i<5&&!p.valid&&index!==i?null:<circle key={p.name} cx={p.x} cy={p.y} r={Math.max(w,h)*(index===i?.019:.012)} stroke="#17202a" strokeWidth="1.5" vectorEffect="non-scaling-stroke" fill={index===i?'white':p.valid?'#2efadb':'#ff9d20'} onClick={e=>{e.stopPropagation();select(i);}}><title>{labels[i]}</title></circle>)}
  </svg>}
  <small>Оранжевый — оценка, не подтверждённая моделью. Ненадёжные точки лица скрыты. Выберите сустав и укажите положение на изображении.</small>
  {points.some(p=>p.source==='outline')&&<button className="btn small" onClick={()=>{setCopy('');setPoints(points.map(p=>p.source==='outline'?{...p,source:'manual',valid:true}:p));}}>Подтвердить разметку по контуру</button>}
  <select aria-label="Сустав" value={index} onChange={e=>select(+e.target.value)}>{points.map((p,i)=><option key={p.name} value={i}>{p.valid?'':'⚠ '}{labels[i]} · {p.source==='manual'?'уточнено':p.source==='outline'?'контур':Math.round(p.score*100)+'%'}</option>)}</select>
  <div className="asset-actions"><label>X <input type="number" min="0" max={w-1} value={selected.x} onChange={e=>set(+e.target.value,selected.y)}/></label><label>Y <input type="number" min="0" max={h-1} value={selected.y} onChange={e=>set(selected.x,+e.target.value)}/></label></div>
  {changes!=='{}'&&<><div className="asset-actions"><button className="btn small" onClick={()=>{setPoints(original);setCopy('');}}>Сбросить</button><button className="btn small" disabled={!usable} onClick={()=>void Promise.resolve().then(()=>navigator.clipboard.writeText('Поправки для анимации, joints: '+changes)).then(()=>setCopy('Вставьте в чат для применения.'),()=>setCopy(changes))}>Копировать точки</button></div><small role="status">{copy||'Не отправлено модели. Скопируйте точки и вставьте в чат.'}</small></>}
 </div>;
}
