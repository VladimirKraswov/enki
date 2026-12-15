// One cutout, one scale and one ground anchor for every clip. Coordinates below
// refer to the visible subject, not to the transparent margins of its canvas.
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
  if(opts.motions.some(m=>m==='run'||m==='walk') && (rows<2 || separation<.17)) fail('ноги не разделены. Выберите позу с просветом между ногами или уточните split.');
  const actualHip=opts.hip??clamp(gapStart[Math.floor(split*w)]/h-.022,.54,.79);
  return {...box,hip:actualHip,limbs:opts.limbs,profile:opts.view==='side',shoulder,split,separation:Math.round(separation*100)/100};
}
export function pose(motion,t,side) {
  const run=motion==='run', gait=run||motion==='walk';
  const period=run?.375:.5, reach=run?.158:.1;
  // Contact travels backwards linearly. During swing the knee leads the shoe.
  function limb(p) {
    const u=clamp((p-period)/(1-period),0,1), lift=Math.sin(Math.PI*u);
    const foot=p<=period ? reach*(1-2*p/period) : -reach*Math.cos(Math.PI*u);
    return {foot:foot*side, knee:(foot*.48+lift*(run?.114:.073))*side,
      lift:lift*(run?.16:.095)*side, hand:-foot*side*.8, contact:p<=period};
  }
  // A sine rounded to integer rows stalls around both extrema on small sprites.
  const pulse=1-4*Math.abs(t-.5);
  const squash=motion==='land' ? .17*Math.sin(Math.PI*Math.sqrt(t)) : motion==='jump' ? .12-.22*t : motion==='fall' ? -.09+.16*t : motion==='idle' ? .032*pulse : 0;
  const rise=gait?(1-Math.cos(4*Math.PI*t))*side*(run?.022:.012):0;
  return {rise,squash,limbs:gait?[limb(t),limb((t+.5)%1)]:null};
}
export function render(image,rig,motion,size,frames) {
  const {x0,y0,w,h,hip,shoulder,split}=rig;
  const sheet={width:size*frames,height:size,data:Buffer.alloc(size*size*frames*4)};
  const scale=Math.min(.79*size/h,.59*size/w), H=h*scale,W=w*scale;
  const ground=Math.floor(size*.92), loop=['idle','walk','run'].includes(motion);
  const L=H*(1-hip), profile=rig.profile;
  for(let i=0;i<frames;i++) {
    const {rise,squash,limbs}=pose(motion,i/(loop?frames:frames-1),size);
    const top=ground-H*(1-squash)-rise, joint=top+H*hip*(1-squash);
    for(let y=0;y<size;y++) for(let x=0;x<size;x++) {
      const X=x+.5-size/2,Y=y+.5,idx=(y*sheet.width+i*size+x)*4;
      function stamp(dx,v,part,shade=1) {
        const u=.5+(X-dx)/(W*(1+squash*.35));
        if(u<0||u>=1||v<0||v>=1|| (part!==null && (u<split?0:1)!==part))return;
        if(part!==null && v<hip+.085 && (u<.205||u>.805))return;
        const p=((y0+Math.floor(v*h))*image.width+x0+Math.floor(u*w))*4;
        if(image.data[p+3]<16)return;
        for(let c=0;c<3;c++)sheet.data[idx+c]=Math.round(image.data[p+c]*shade);
        sheet.data[idx+3]=image.data[p+3];
      }
      if(!limbs){ stamp(0,(Y-top)/(H*(1-squash)),null);continue; }
      if(Y>=joint) {
        for(const part of [0,1]) {
          const l=limbs[part], sign=part===0?-1:1;
          const jointMap=rig.limbs?.[part];
          const boot=jointMap?clamp((1-jointMap.ankle)*H,L*.12,L*.45):L*.34;
          const lift=Math.min(l.lift,L*.36), ankle=ground-lift-boot;
          const z=clamp((Y-joint)/Math.max(1,ankle-joint),0,1);
          const advance=profile?l.foot*.78:sign*(lift*.48+l.foot*.1);
          const bend=profile?l.knee*.65:advance*.5+sign*lift*.25;
          const k=clamp(jointMap?.knee??.5,.22,.78);
          const dx=z<k?bend*z/k:bend+(advance-bend)*(z-k)/(1-k);
          const v=Y<ankle?hip+z*(L-boot)/H:1+(Y-ground+lift)/H;
          stamp(dx,v,part,profile&&part===0?.8:1);
        }
      }
      const v=(Y-top)/H;
      if(v<shoulder)stamp(0,v,null);
      else {
        const u=.5+X/W, outer=u<.205||u>.805;
        if(v<hip && !outer)stamp(0,v,null);
        if(outer && v<hip+.085) {
          const l=limbs[u<.5?0:1];
          const jointMap=rig.limbs?.[u<.5?0:1];
          const elbow=clamp(jointMap?.elbow??shoulder+.145,shoulder+.04,1);
          const wrist=clamp(jointMap?.wrist??shoulder+.29,elbow+.04,1.04);
          const arm=v<elbow?.5*(v-shoulder)/(elbow-shoulder):.5+.5*clamp((v-elbow)/(wrist-elbow),0,1);
          const amount=arm*clamp((Math.abs(X)/W-.295)/.1,0,1);
          const hand=clamp(l.hand,-W*.23,W*.23);
          const vy=v+amount*hand*.52/H;
          if(vy<hip+.085)stamp(amount*hand*.29,vy,null);
        }
      }
    }
  }
  return {sheet,ground,loop};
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
