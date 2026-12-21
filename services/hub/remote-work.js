/* Compact consecutive work-only assistant entries without changing history. */
const visible = part => !part.synthetic && !part.ignored;
function workOnly(message) {
  const parts=(message.parts || []).filter(visible);
  return message.info?.role==='assistant' && !message.info.error && !message.info.summary && parts.length>0 &&
    parts.every(part=>part.type==='reasoning' || part.type==='tool' || (part.type==='text' && !part.text?.trim()));
}
export function compactWork(messages) {
  const out=[];
  for(const message of messages) {
    if(!workOnly(message)){out.push(message);continue;}
    const previous=out.at(-1);
    if(previous?.remoteWork && previous.info.modelID===message.info.modelID && previous.info.providerID===message.info.providerID && previous.info.sessionID===message.info.sessionID)
      previous.parts.push(...message.parts);
    else out.push({...message,parts:[...message.parts],remoteWork:true});
  }
  return out;
}
export function reasoningRuns(parts) {
  const out=[];
  for(const part of parts || []) {
    if(!visible(part))continue;
    if(part.type==='reasoning' && part.text) {
      const previous=out.at(-1);
      if(previous?.type==='reasoning') {previous.text+='\n\n'+part.text;previous.count++;}
      else out.push({...part,count:1});
    } else if(part.type==='tool' || (part.type==='text' && part.text?.trim()) || part.type==='file')out.push(part);
  }
  return out;
}
