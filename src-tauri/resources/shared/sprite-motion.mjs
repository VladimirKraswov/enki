// One cutout, one scale and one ground anchor for every clip. Coordinates below
// refer to the visible subject, not to the transparent margins of its canvas.
import {contactTime,layeredFrame,proportions} from './motion-layers.mjs';
export const motions=['idle','walk','run','jump','fall','land'];
const clamp=(v,a,b)=>Math.min(b,Math.max(a,v));
const fail=message=>{throw Error('Спрайт: '+message);};
export function bounds({width,height,data}) {
  let x0=width,y0=height,x1=-1,y1=-1,clear=0;
  for(let y=0;y<height;y++) for(let x=0;x<width;x++) {
    if(data[(y*width+x)*4+3]<32){clear++;continue;}
    x0=Math.min(x,x0);x1=Math.max(x,x1);y0=Math.min(y0,y);y1=y;
  }
  if(clear<width*height*.04 || x1-x0<7 || y1-y0<15) fail('нужен один видимый персонаж на прозрачном фоне. Используйте @isolate.');
  return {x0,y0,w:x1-x0+1,h:y1-y0+1};
}
export function rig(image,opts) {
  const box=bounds(image), {w,h,x0,y0}=box;
  const hip=opts.hip??.59, shoulder=opts.shoulder??.4;
  if(!Number.isFinite(hip)||hip<.45||hip>.8||!Number.isFinite(shoulder)||shoulder<.18||shoulder>hip-.08) fail('проверьте высоты плеч и бёдер (доли роста).');
  // Find a persistent gap in the lower legs, not a transparent column outside both feet.
  const scores=new Float32Array(w), gapStart=new Int32Array(w).fill(h);
  let rows=0;
  for(let y=Math.floor(h*(hip+.3*(1-hip)));y<h;y++) {
    let l=w,r=-1;
    const solid=x=>image.data[((y0+y)*image.width+x0+x)*4+3]>100;
    for(let x=0;x<w;x++) if(solid(x)){l=Math.min(x,l);r=x;}
    if(r-l<w*.15) continue;
    rows++;
    for(let x=l+1;x<r;x++) if(!solid(x)) {scores[x]++;gapStart[x]=Math.min(y,gapStart[x]);}
  }
  let mid=Math.floor(w/2);
  for(let x=Math.ceil(w*.27);x<w*.73;x++) if(scores[x]>scores[mid]) mid=x;
  const split=opts.split??mid/w;
  if(!Number.isFinite(split)||split<.25||split>.75) fail('split — доля ширины от 0.25 до 0.75.');
  const separation=scores[Math.floor(split*w)]/Math.max(1,rows);
  const occluded=rows<2 || separation<.17;
  if(opts.motions.some(m=>m==='run'||m==='walk') && occluded && !(opts.hip!==undefined && opts.split!==undefined)) fail('ноги не разделены. Нужен просвет либо подтверждённые hip и split.');
  const actualHip=opts.hip??clamp(gapStart[Math.floor(split*w)]/h-.022,.54,.74);
  const armWidth=opts.armWidth??.205;
  if(!Number.isFinite(armWidth)||armWidth<0||armWidth>.28||!['left','right'].includes(opts.near??'right'))fail('armWidth: 0–0.28, near: left или right.');
  return {...box,...proportions(image,box,actualHip,split,opts.shoulder),hip:actualHip,limbs:opts.limbs,profile:opts.view==='side',split,armWidth,near:opts.near==='left'?0:1,occluded,separation:Math.round(separation*100)/100};
}
export function pose(motion,t,side) {
  const run=motion==='run', gait=run||motion==='walk';
  const period=contactTime(motion), reach=run?.158:.1;
  // Contact travels backwards linearly. During swing the knee leads the shoe.
  function limb(p) {
    const u=clamp((p-period)/(1-period),0,1), lift=Math.sin(Math.PI*u);
    const foot=p<=period ? reach*(1-2*p/period) : -reach*Math.cos(Math.PI*u);
    return {foot:foot*side, knee:(foot*.48+lift*(run?.114:.073))*side,
      lift:lift*(run?.16:.095)*side, hand:-foot*side*.8, contact:p<=period};
  }
  // A sine rounded to integer rows stalls around both extrema on small sprites.
  const pulse=1-4*Math.abs(((t+.25)%1)-.5);
  // Anticipation, quick extension and settle. Departure and fall share an
  // apex, while the landing starts in the last falling pose and ends at rest.
  const ease=x=>x*x*(3-2*x);
  const squash=motion==='land' ? (t<.24 ? .04+.13*ease(t/.24) : .17*(1-t)/.76-.045*Math.sin((t-.24)*Math.PI/.76))
    : motion==='jump' ? (t<.18 ? .14*ease(t/.18) : t<.63 ? .14-.24*ease((t-.18)/.45) : -.1+.06*(t-.63)/.37)
    : motion==='fall' ? -.04+.08*t : motion==='idle' ? .032*pulse : 0;
  const rise=gait?(1-Math.cos(4*Math.PI*(t-(run?.16:0))))*side*(run?.022:.012):0;
  return {rise,squash,limbs:gait?[limb(t),limb((t+.5)%1)]:null};
}
export function render(image,rig,motion,size,frames) {
  const sheet={width:size*frames,height:size,data:Buffer.alloc(size*size*frames*4)};
  const ground=Math.floor(size*.92), loop=['idle','walk','run'].includes(motion);
  const detached=[];
  for(let i=0;i<frames;i++) {
    const t=i/(loop?frames:frames-1);
    if(layeredFrame(sheet,image,rig,motion,size,i,t,pose(motion,t,1),ground))detached.push(i+1);
  }
  return {sheet,ground,loop,detached};
}

// Audit exported pixels, not just the animation plan. Alpha and colour changes
// are scored separately from verification of anatomical motion (a visual task).
export function audit(sheet,frames,loop=true) {
  const {width,height,data}=sheet, side=width/frames;
  if(!Number.isInteger(side)||side<8||!Number.isInteger(frames)||frames<2||frames>16)fail('проверьте число и ширину кадров.');
  const feet=[],areas=[],changes=[],warnings=[],opposite=[];
  let clipped=false;
  for(let i=0;i<frames;i++) {
    let area=0,foot=-1,delta=0,total=0,intersection=0,union=0;
    for(let y=0;y<height;y++) for(let x=0;x<side;x++) {
      const a=(y*width+i*side+x)*4,b=(y*width+((i+1)%frames)*side+x)*4;
      const on=data[a+3]>96, next=data[b+3]>96;
      if(loop && frames%2===0 && i<frames/2 && y>=height*.52){
        const other=data[a+frames/2*side*4+3]>96;
        if(on||other)union++;
        if(on&&other)intersection++;
      }
      if(on){area++;foot=y;if(!x||!y||x===side-1||y===height-1)clipped=true;}
      if(on||next){total++;if(on!==next||Math.abs(data[a]-data[b])+Math.abs(data[a+1]-data[b+1])+Math.abs(data[a+2]-data[b+2])>72)delta++;}
    }
    if(!area)fail(`пустой кадр ${i+1}.`);
    if(union)opposite.push(Math.round(100*intersection/union));
    feet.push(foot);areas.push(area);
    if(loop||i<frames-1)changes.push(Math.round(delta*1000/total)/10);
  }
  if(clipped)warnings.push('Силуэт касается края');
  if(changes.some(d=>d<.5))warnings.push('Соседние кадры почти одинаковы');
  if(Math.min(...areas)<.65*Math.max(...areas))warnings.push('Сильно меняется площадь силуэта');
  if(loop && changes.at(-1)>Math.max(15,2*changes.slice().sort((a,b)=>a-b)[Math.floor(changes.length/2)]))warnings.push('Резкий переход в начало');
  return {feet,changes,opposite,warnings};
}
