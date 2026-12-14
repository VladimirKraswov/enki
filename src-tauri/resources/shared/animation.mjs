import {decode,encode} from './motion-png.mjs';
import {motions,rig,render,audit} from './sprite-motion.mjs';
import {saveImage,sha256} from './image-generation-png.mjs';
import {withImageState} from './image-generation-context.mjs';

function integer(value,min,max,label) {
  if(!Number.isInteger(value)||value<min||value>max)throw Error(`Спрайт: ${label} от ${min} до ${max}.`);
  return value;
}
function inspect(sheet,frames,loop,gait) {
  const result=audit(sheet,frames,loop);
  if(gait && result.opposite.length && result.opposite.every(n=>n>=80))result.warnings.push('Похожие ноги в обеих половинах цикла. Проверьте смену опоры.');
  if(gait && Math.max(...result.feet)-Math.min(...result.feet)>sheet.height*.12)result.warnings.push('Заметное смещение линии опоры');
  return result;
}
export async function animation(name,args,ctx,input,signal) {
  const frames=integer(args.frames??8,4,12,'кадров');
  const image=decode(input.bytes);
  if(name==='audit_sheet')return {audit:inspect(image,frames,args.loop!==false,true),note:'Техническая проверка пикселей, не оценка анатомии.'};
  const size=integer(args.size??96,32,Math.min(256,Math.floor(2048/frames)),'размер кадра');
  const fps=integer(args.fps??12,2,30,'FPS');
  const actions=args.motions??['idle','walk','run','jump','fall','land'];
  if(!Array.isArray(actions)||!actions.length||actions.length>6||new Set(actions).size!==actions.length||actions.some(a=>!motions.includes(a)))throw Error('Спрайт: выберите разные движения из idle, walk, run, jump, fall, land.');
  if(args.view!==undefined&&!['front','side'].includes(args.view))throw Error('Спрайт: view — front или side.');
  const joints=rig(image,{...args,motions:actions});
  const fingerprint=sha256(JSON.stringify(['motion-v1',ctx.id,ctx.messageID,input.sha256,size,frames,fps,actions,joints]));
  const id=fingerprint.slice(0,32).replace(/(.{8})(.{4})(.{4})(.{4})(.{12})/,'$1-$2-$3-$4-$5');
  await withImageState(ctx,state=>{
    const budgets=state.motion??={};
    const keys=budgets[ctx.messageID]??=[];
    if(!keys.includes(id)) {
      if(keys.length>=2) throw Error('Спрайт: уже созданы два комплекта движения. Остановитесь и покажите лучший.');
      keys.push(id);
    }
    for(const key of Object.keys(budgets).slice(0,-32))delete budgets[key];
  });
  const images=[],vision=[];
  for(const motion of actions) {
    signal?.throwIfAborted();
    const {sheet,ground,loop}=render(image,joints,motion,size,frames);
    const report=inspect(sheet,frames,loop,motion==='walk'||motion==='run');
    const png=encode(sheet),filename=`image-0${images.length+1}.png`;
    const url=await saveImage(ctx.directory,id,filename,png);
    const clip={motion,size,frames,fps,loop,anchor:[size/2,ground],...report};
    images.push({name:filename,url,width:sheet.width,height:size,alpha:true,clip});
    if(ctx.supportsVision===true && (motion==='run'||actions.length===1||(!actions.includes('run')&&motion==='walk')))vision.push(png.toString('base64'));
    await new Promise(resolve=>setImmediate(resolve));
  }
  return {enkiImages:1,status:'completed',images,vision,rig:joints,source_sha256:input.sha256,
    note:'Ленты слева направо. anchor — точка у земли. Высоту прыжка задаёт игра. Проверены пиксели, не анатомия. Проверьте движение в игре в обе стороны. Не выдавайте смену кадров за проверку качества.'};
}
