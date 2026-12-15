import {bounds} from './sprite-motion.mjs';
export const joints=['nose','leftEye','rightEye','leftEar','rightEar','leftShoulder','rightShoulder','leftElbow','rightElbow','leftWrist','rightWrist','leftHip','rightHip','leftKnee','rightKnee','leftAnkle','rightAnkle'];
export const bones=[[0,1],[0,2],[1,3],[2,4],[5,6],[5,7],[7,9],[6,8],[8,10],[5,11],[6,12],[11,12],[11,13],[13,15],[12,14],[14,16]];
// Infer a saturated, nearly uniform backing colour only from invisible pixels.
// Flood from transparency, never erase a matching enclosed emblem or original file.
export function cleanMatte(image) {
  const {width,height,data}=image, bins=new Uint32Array(4096);
  let total=0,mode=0;
  for(let i=0;i<data.length;i+=4){
    if(data[i+3]>12||Math.max(data[i],data[i+1],data[i+2])-Math.min(data[i],data[i+1],data[i+2])<96)continue;
    const bin=(data[i]>>4)*256+(data[i+1]>>4)*16+(data[i+2]>>4);
    total++;bins[bin]++;if(bins[bin]>bins[mode])mode=bin;
  }
  if(total<Math.max(64,width*height*.005)||bins[mode]<total*.7)return {image,removed:0};
  const r=(mode>>8)*16+8,g=((mode>>4)&15)*16+8,b=(mode&15)*16+8;
  const out=Buffer.from(data),queue=new Uint32Array(width*height),seen=new Uint8Array(width*height);
  let head=0,tail=0,removed=0,opaque=0;
  for(let k=0;k<seen.length;k++){
    if(data[k*4+3]<16){queue[tail++]=k;seen[k]=1;}else opaque++;
  }
  function visit(k){
    if(seen[k])return;
    seen[k]=1; const i=k*4;
    if((data[i]-r)**2+(data[i+1]-g)**2+(data[i+2]-b)**2>48**2)return;
    out[i+3]=0;removed++;queue[tail++]=k;
  }
  while(head<tail){const k=queue[head++];if(k%width)visit(k-1);if(k%width<width-1)visit(k+1);if(k>=width)visit(k-width);if(k+width<seen.length)visit(k+width);}
  if(!removed||removed>opaque*.35)return {image,removed:0};
  return {image:{width,height,data:out},removed};
}
export function tensor(image) {
  const {x0,y0,w,h}=bounds(image);
  const scale=172/Math.max(w,h),cx=x0+w/2,cy=y0+h/2;
  const pixels=Buffer.alloc(192*192*3,238);
  for(let j=0;j<192;j++)for(let i=0;i<192;i++){
    const x=Math.floor(cx+(i+.5-96)/scale), y=Math.floor(cy+(j+.5-96)/scale);
    if(x<0||y<0||x>=image.width||y>=image.height)continue;
    const p=(y*image.width+x)*4,alpha=image.data[p+3]/255;
    for(let k=0;k<3;k++)pixels[(j*192+i)*3+k]=Math.round(image.data[p+k]*alpha+238*(1-alpha));
  }
  return {rgb:pixels.toString('base64'),cx,cy,scale};
}
// Secondary proposal for upright, front-facing stylised bipeds only. It is
// intentionally never labelled as neural detection or applied without approval.
function outline(image,points) {
  const {x0,y0,w,h}=bounds(image);
  const span=f=>{
    const y=y0+Math.floor(f*h);let l=w,r=-1;
    for(let x=0;x<w;x++)if(image.data[(y*image.width+x0+x)*4+3]>110){l=Math.min(l,x);r=x;}
    return {l,r,y,width:r-l};
  };
  const rows=(a,b)=>Array.from({length:b-a+1},(_,i)=>span((a+i)/100)).filter(r=>r.width>w*.25);
  const neck=rows(24,46).sort((a,b)=>a.width-b.width)[0];
  const lower=rows(64,86).sort((a,b)=>a.width-b.width)[0];
  if(!neck||!lower)return;
  const shoulder=(neck.y-y0)/h+.07,hip=Math.min(.735,Math.max(.58,(lower.y-y0)/h-.105));
  if(hip-shoulder<.1)return;
  const levels=[shoulder,(shoulder+hip)/2,hip,hip,(hip+.88)/2,.88];
  for(let i=5;i<17;i++){
    const point=points[i];if(point.source==='manual')continue;
    const row=span(levels[Math.floor((i-5)/2)]);if(row.width<=0)continue;
    const inset=i<7?.18:i<11?.105:i<13?.32:.24;
    Object.assign(point,{x:x0+Math.round(row.l+row.width*(i%2?1-inset:inset)),y:row.y,source:'outline',valid:false});
  }
}
export function resolvePose(image,box,response,overrides={}) {
  if(response?.model!=='movenet-lightning'||!Array.isArray(response.points)||response.points.length!==17||!overrides||typeof overrides!=='object'||Array.isArray(overrides)||Object.keys(overrides).some(k=>!joints.includes(k)))throw Error('Спрайт: неверные данные позы.');
  const points=response.points.map((row,i)=>{
    if(!Array.isArray(row)||row.length!==3||!row.every(v=>Number.isFinite(v)&&v>=0&&v<=1))throw Error('Спрайт: некорректные координаты модели.');
    const [u,v,score]=row, name=joints[i], fix=overrides[name];
    const x=Math.round(box.cx+(u*192-96)/box.scale),y=Math.round(box.cy+(v*192-96)/box.scale);
    if(fix!==undefined){
      if(!Array.isArray(fix)||fix.length!==2||!fix.every(Number.isInteger)||fix[0]<0||fix[1]<0||fix[0]>=image.width||fix[1]>=image.height)throw Error('Спрайт: координаты сустава вне кадра.');
      return {name,x:fix[0],y:fix[1],score,source:'manual',valid:true};
    }
    return {name,x,y,score,source:'model',valid:score>=.32&&x>=0&&y>=0&&x<image.width&&y<image.height};
  });
  const usable=points.slice(5).every(p=>p.valid)&&[5,6].every(i=>points[i].y<points[i+6].y&&points[i+6].y<points[i+8].y&&points[i+8].y<points[i+10].y);
  const detected=points.map(p=>({...p}));
  if(!usable)outline(image,points);
  const missing=detected.filter(p=>!p.valid).map(p=>p.name);
  return {model:response.model,points,bones,missing,usable,...(!usable?{detected}:{})};
}
// Reconstruct only small transparent breaks inside a limb's corridor. Never
// overwrite visible pixels or invent a whole limb from uncertain landmarks.
export function restore(image,pose) {
  if(!pose.usable)throw Error('Спрайт: для восстановления уточните суставы.');
  const {width,height,data}=image,out=Buffer.from(data),p=pose.points;
  let restored=0;
  for(const [a,b] of bones.slice(6)) {
    if(![5,6,7,8,11,12,13,14].includes(a)||b-a!==2)continue;
    const mirror=a%2?1:-1;
    const start=p[a],end=p[b],other=p[a+mirror],tip=p[b+mirror];
    const dx=end.x-start.x,dy=end.y-start.y,len=Math.hypot(dx,dy);
    const u=tip.x-other.x,v=tip.y-other.y,ref=Math.hypot(u,v);
    if(len<8||ref<8||len/ref>1.75||len/ref<.55)continue;
    const idx=(x,y)=>x>=0&&x<width&&y>=0&&y<height?(y*width+x)*4:-1;
    const radius=Math.max(1,Math.round(len*.105));
    for(let step=0;step<=len;step++) for(let offset=-radius;offset<=radius;offset++) {
      const t=step/len;
      const at=d=>idx(Math.round(start.x+dx*(t+d)-dy*offset/len),Math.round(start.y+dy*(t+d)+dx*offset/len));
      const i=at(0),j=idx(Math.round(other.x+t*u+v*offset/ref),Math.round(other.y+t*v-u*offset/ref));
      if(i<0||j<0||out[i+3]||data[j+3]<180)continue;
      if(![-.15,.15].every(d=>at(d)>=0&&data[at(d)+3]>128))continue;
      data.copy(out,i,j,j+4);restored++;
    }
  }
  return {image:{width,height,data:out},restored};
}
export function applyJoints(image,pose,opts){
  if(!pose.usable)throw Error('Спрайт: не все суставы надёжны или поза не вертикальная. Проверьте $.image.pose и уточните joints.');
  const {x0,y0,w,h}=bounds(image),p=pose.points;
  const level=i=>((p[i].y+p[i+1].y)/2-y0)/h;
  const byX=(i,j)=>[i,j].sort((a,b)=>p[a].x-p[b].x);
  const leg=byX(11,12), arm=byX(5,6);
  const split=((p[15].x+p[16].x)/2-x0)/w;
  return {...opts,hip:opts.hip??level(11),shoulder:opts.shoulder??level(5),split:opts.split??split,
    limbs:leg.map((index,i)=>({knee:(p[index+2].y-p[index].y)/Math.max(1,p[index+4].y-p[index].y),
      ankle:(p[index+4].y-y0)/h,elbow:(p[arm[i]+2].y-y0)/h,wrist:(p[arm[i]+4].y-y0)/h}))};
}
