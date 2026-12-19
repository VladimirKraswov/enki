// Only closed categories cross IPC. Never send exception messages, event payloads or URLs.
type Code = 'ui.error'|'ui.rejection'|'stream.failure'|'hub.failure'|'task.failure'|'task.verification'|'tool.failure'|'model.retry'|'voice.capture'|'voice.empty'|'voice.queue'|'voice.seam'|'voice.asr';
const pending=new Map<Code,number>();
let timer:ReturnType<typeof setTimeout>|undefined;
export function incident(code:Code){
  if(typeof window==='undefined'||!('__TAURI_INTERNALS__' in window))return;
  pending.set(code,Math.min(65535,(pending.get(code)??0)+1));
  timer??=setTimeout(()=>{
    timer=undefined;
    const counts=Object.fromEntries(pending);pending.clear();
    void import('@tauri-apps/api/core').then(api=>api.invoke('record_incidents',{counts})).catch(()=>{});
  },2000);
}
