// Only the DTO types cross the UI boundary. Profiles never change endpoint, model,
// reasoning level, credentials, access rules or the list of registered tools.
export interface HarnessProfile {
  providerID:string; modelID:string;
  instructions?:'compact'|'full';
  context?:'adaptive'|'original';
  tools?:'compact'|'full';
  memory?:'relevant'|'off';
  hints?:boolean;
  precision?:'on'|'off';
  review?:'standard'|'guided'|'strict';
  threshold?:number;
  note?:string;
}
export type ProfileTarget = Pick<HarnessProfile,'providerID'|'modelID'>;
export function profileFor(profiles:readonly HarnessProfile[]|undefined,provider:string,id:string){
  return profiles?.find(p=>p.providerID===provider&&p.modelID===id);
}
export function resolveHarness(profiles:readonly HarnessProfile[]|undefined,provider:string,id:string){
  const p=profileFor(profiles,provider,id);
  const legacy=provider.startsWith('local-');
  return {
    precision:p?.precision?p.precision==='on':provider==='local-qwen'&&id==='qwen38-flash-next',
    compact:p?.instructions?p.instructions==='compact':legacy,
    project:p?.context?p.context==='adaptive':legacy,
    compactTools:p?.tools?p.tools==='compact':legacy,
    memory:p?.memory??(legacy?'relevant':'recent'),
    hints:p?.hints??false,review:p?.review??'standard',note:p?.note??'',threshold:p?.threshold,
  };
}
const enums:Record<string,readonly string[]>={precision:['on','off'],instructions:['compact','full'],context:['adaptive','original'],tools:['compact','full'],memory:['relevant','off'],review:['standard','guided','strict']};
export function validProfiles(value:unknown):value is HarnessProfile[]{
  if(!Array.isArray(value)||value.length>128)return false;
  const seen=new Set<string>();
  for(const p of value){
    if(!p||typeof p!=='object'||Array.isArray(p))return false;
    if(![p.providerID,p.modelID].every(x=>typeof x==='string'&&x.trim()===x&&x.length>0&&x.length<=512&&!/[\x00-\x1f\x7f]/.test(x)))return false;
    const key=JSON.stringify([p.providerID,p.modelID]);if(seen.has(key))return false;seen.add(key);
    for(const [k,v] of Object.entries(p)){
      if(k==='modelID'||k==='providerID')continue;
      if(k==='threshold'){if(typeof v!=='number'||!Number.isInteger(v)||v<30||v>95)return false;}
      else if(k==='note'){if(typeof v!=='string'||v.length>800||/[\x00-\x08\x0b-\x1f\x7f]/.test(v))return false;}
      else if(k==='hints'){if(typeof v!=='boolean')return false;}
      else if(!Object.prototype.hasOwnProperty.call(enums,k)||typeof v!=='string'||!enums[k].includes(v))return false;
    }
  }
  return true;
}
