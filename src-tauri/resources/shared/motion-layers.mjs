// Inverse-map each articulated cutout independently. A nearer opaque limb
// occludes its partner; a transparent hole never wipes out the layer behind it.
const clamp=(v,a,b)=>Math.max(a,Math.min(b,v));
const smooth=t=>t*t*(3-2*t);
export const contactTime=motion=>motion==='run' ? .32 : .5;
const reachFor=(rig,H,motion)=>Math.max(1,(Math.min(...rig.soles)-rig.hip)*H)*(motion==='run' ? .51 : .32);

export function proportions(image,box,hip,split,customShoulder) {
  const {x0,y0,w,h}=box;
  const at=(u,v)=>image.data[((y0+Math.floor(v*h))*image.width+x0+Math.floor(u*w))*4+3];
  // Narrowest sustained neck above the torso. Large heads and ears belong to
  // the rigid layer even when they extend beyond both shoulders.
  let neck=.36,min=Infinity,max=0;
  for(let row=24;row<=Math.min(49,100*hip-15);row++){
    let sum=0;
    for(let k=-1;k<=1;k++)for(let x=0;x<64;x++)if(at((x+.5)/64,(row+k)/100)>96)sum++;
    max=Math.max(max,sum);
    if(sum<min&&sum>24){min=sum;neck=row/100;}
  }
  const shoulder=customShoulder??(min>max*.9?.4:clamp(neck+.046,.36,hip-.08));
  // Ignore tiny matte fragments when locating the floor and the two feet.
  const soles=[1,1],centers=[.3,.7];
  for(let side=0;side<2;side++)for(let row=199;row>hip*200;row--){
    let count=0,sum=0;
    for(let x=0;x<80;x++)if(Number((x+.5)/80>=split)===side&&at((x+.5)/80,row/200)>112){count++;sum+=(x+.5)/80;}
    if(count>=4){soles[side]=(row+1)/200;centers[side]=sum/count;break;}
  }
  // A hanging glove can extend below the hip. Follow it only while there
  // is a transparent gap separating it from the leg on the same side.
  const cuffs=[0,1].map(part=>{
    let end=hip+.04;
    for(let row=Math.floor(hip*100);row<Math.min(hip+.14,.9)*100;row++){
      const y=row/100;
      let last=-1;
      for(let x=0;x<=26;x++){
        if(at(part?1-(x+.5)/100:(x+.5)/100,y)>96)last=x;
        else if(last>=0&&x-last>=3){end=y+.01;break;}
      }
    }
    return Math.max(hip+.04,end);
  });
  return {shoulder,soles,centers,cuffs};
}

// Each leg has a planted phase, toe-off and a curved return. Heel translation
// and the knee bend are limited by the visible segment, not the cell width.
export function legPlan(rig,part,H,W,ground,joint,limb,motion,t) {
  const side=part?1:-1, profile=rig.profile, run=motion==='run';
  const map=rig.limbs?.[part],sole=rig.soles[part];
  const length=Math.max(2,(sole-rig.hip)*H);
  const boot=clamp(map?(sole-map.ankle)*H:length*.29,length*.14,length*.38);
  const maxReach=reachFor(rig,H,motion);
  const swing=limb?limb.foot/(run?.158:.1):0;
  const air=limb?limb.lift/(run?.16:.095):0;
  const tuck=motion==='jump'?smooth(t):motion==='fall'?1-smooth(t):0;
  const lift=limb?air*length*(run?.36:.22):tuck*length*(part?.26:.09);
  // Remove most of the neutral stance offset only in side locomotion.
  const origin=profile&&limb?clamp((rig.centers[part]-.5)*W,-length*.55,length*.55):0;
  const advance=profile?(swing*maxReach-origin+side*tuck*length*.22):side*(lift*.43+swing*length*.05);
  const knee=clamp(map?.knee??.49,.25,.75);
  const root=-origin*.66;
  const bend=root+(advance-root)*knee+(profile?1:side)*(lift*.7+Math.max(0,length-(ground-joint))*.45);
  const ankle=ground-lift-boot;
  return {root,length,boot,advance,lift,bend,ankle,knee,sole};
}

export function cycleDistance(rig,size,motion) {
  if(!rig.profile || !['walk','run'].includes(motion))return undefined;
  const H=Math.min(.79*size,.56*size*rig.h/rig.w);
  return Math.round(2*reachFor(rig,H,motion)/contactTime(motion)*100)/100;
}

export function layeredFrame(sheet,image,rig,motion,size,index,t,phase,ground) {
  const {x0,y0,w,h,hip,shoulder,split,profile}=rig;
  const H=Math.min(.79*size,.56*size*h/w),W=H*w/h;
  const L=H*(Math.max(...rig.soles)-hip),gait=!!phase.limbs;
  const rise=gait?phase.rise*size*Math.min(1,L/(size*.26)):0;
  const compression=phase.squash*H;
  const joint=ground-L-rise+compression*Math.min(.54,L/H*2);
  const top=ground-L-H*hip-rise+compression*Math.min(1,L/H*3.8);
  const neck=top+H*shoulder;
  const legs=[0,1].map(i=>legPlan(rig,i,H,W,ground,joint,phase.limbs?.[i],motion,t));
  const near=rig.near,far=1-near;
  const lean=profile&&gait?(motion==='run'?.063:.023)*H:0;
  const sway=gait&&!profile?Math.sin(2*Math.PI*t)*W*.045:0;
  const bodyX=lean+sway;
  const span=Math.max(1,joint-neck);
  const stride=phase.limbs?.[0].hand??0;
  const arms=[0,1].map(i=>{
    const armEnd=rig.cuffs[i];
    const map=rig.limbs?.[i];
    const wrist=clamp(map?.wrist??armEnd-.035,shoulder+.1,armEnd);
    const elbow=clamp(map?.elbow??(shoulder+wrist)/2,shoulder+.035,wrist-.035);
    const swing=gait?(i?-stride:stride)/(motion==='run'?.1264:.08):0;
    const reach=clamp((wrist-shoulder)/(armEnd-shoulder),.5,1);
    const raise=motion==='jump'?smooth(t):motion==='fall'?1-smooth(t):0;
    const sign=i?1:-1;
    // In side view the lead elbow stays bent even on the back swing.
    const angle=profile&&gait?swing*(motion==='run'?.64:.38)-sign*.18:sign*(raise*.6+Math.abs(swing)*.16);
    const bend=profile&&gait?reach*(motion==='run'?.72:.33):0;
    const pivot=sign*W*(.5-rig.armWidth*.48);
    const upper=(elbow-shoulder)*H;
    return {pivot,upper,cos:Math.cos(angle),sin:Math.sin(angle),
      foreCos:Math.cos(angle+bend),foreSin:Math.sin(angle+bend)};
  });
  const src=image.data,dst=sheet.data;
  for(let y=0;y<size;y++)for(let x=0;x<size;x++){
    const X=x+.5-size/2,Y=y+.5,idx=(y*sheet.width+index*size+x)*4;
    function stamp(u,v,shade=1){
      if(u<0||v<0||u>=1||v>=1)return;
      const p=((y0+Math.floor(v*h))*image.width+x0+Math.floor(u*w))*4;
      const a=src[p+3];if(a<32)return;
      const back=dst[idx+3]*(1-a/255),out=a+back;
      for(let k=0;k<3;k++)dst[idx+k]=Math.round((src[p+k]*shade*a+dst[idx+k]*back)/out);
      dst[idx+3]=Math.round(out);
    }
    function leg(part){
      const {root,advance,bend,lift,ankle,knee,boot,sole}=legs[part];
      if(Y<joint-.5||Y>=ground-lift)return;
      const z=clamp((Y-joint)/Math.max(1,ankle-joint),0,1);
      const dx=z<knee?root+(bend-root)*z/knee:bend+(advance-bend)*(z-knee)/(1-knee);
      const v=Y<ankle?hip+z*(sole-hip-boot/H):sole+(Y-ground+lift)/H;
      const u=.5+(X-dx)/W;
      if(Number(u>=split)!==part || (v<rig.cuffs[part]&&(u<rig.armWidth||u>1-rig.armWidth)))return;
      stamp(u,v,profile&&part===far?.79:1);
    }
    function arm(part){
      if(Y<neck || !rig.armWidth)return;
      const {pivot,upper,cos,sin,foreCos,foreSin}=arms[part];
      const x=X-bodyX-pivot,y=Y-neck;
      const shade=profile&&part===far?.84:1;
      function sample(across,along){
        const u=.5+(pivot+across)/W,v=shoulder+along/H;
        if(v>=rig.cuffs[part] || v<shoulder || (part?u<1-rig.armWidth:u>=rig.armWidth))return;
        stamp(u,v,shade);
      }
      const length=x*sin+y*cos;
      if(length<upper+1)sample(x*cos-y*sin,length);
      // Keep the shoulder socket connected while the upper arm turns away.
      if(y<Math.min(upper*.5,W*.10))sample(x,y);
      const fx=x-upper*sin,fy=y-upper*cos;
      const lower=fx*foreSin+fy*foreCos;
      if(lower>=-1)sample(fx*foreCos-fy*foreSin,upper+lower);
    }
    if(Y<neck){stamp(.5+(X-bodyX)/W,(Y-top)/H);continue;}
    arm(far);leg(far);leg(near);
    if(Y<joint){
      const z=(Y-neck)/span;
      const u=.5+(X-bodyX*(1-z))/W;
      if(u>=rig.armWidth&&u<1-rig.armWidth)stamp(u,shoulder+z*(hip-shoulder));
    }
    arm(near);
  }
  return components(sheet,index,size,neck);
}

// Keep head ornaments. Only remove tiny free-floating slivers below the neck;
// a detached hand or boot is a review finding, never silently erased.
function components(sheet,index,size,neck){
  const seen=new Uint8Array(size*size),queue=new Int32Array(seen.length);
  const offset=n=>4*(Math.floor(n/size)*sheet.width+index*size+n%size);
  let detached=false;
  for(let n=0;n<seen.length;n++){
    if(seen[n]||sheet.data[offset(n)+3]<32)continue;
    let head=0,tail=0;
    function visit(k){
      if(seen[k]||sheet.data[offset(k)+3]<32)return;
      seen[k]=1;queue[tail++]=k;
    }
    visit(n);
    while(head<tail){
      const p=queue[head++],x=p%size;
      for(const q of [p-size,p,p+size])if(q>=0&&q<seen.length){
        if(x)visit(q-1);visit(q);if(x<size-1)visit(q+1);
      }
    }
    if(n<size*neck)continue;
    if(tail>Math.max(2,size*size*.0005)){detached=true;continue;}
    for(let j=0;j<tail;j++)sheet.data.fill(0,offset(queue[j]),offset(queue[j])+4);
  }
  return detached;
}
