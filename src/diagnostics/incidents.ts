// Only closed categories cross IPC. Never send exception messages, event payloads or URLs.
type Code = 'ui.error'|'ui.rejection'|'stream.failure'|'hub.failure'|'hub.local_path'|'hub.timeout'|'hub.network'|'hub.tls'|'hub.http4xx'|'hub.http5xx'|'hub.interrupted'|'task.failure'|'task.verification'|'tool.failure'|'model.retry'|'voice.capture'|'voice.empty'|'voice.queue'|'voice.seam'|'voice.asr';
// Directory and global activity feeds can deliver the same outcome. Never persist IDs.
const recent=new Set<string>();
export function taskFailure(session:string, command:unknown, verification:boolean){
  if(typeof command==='string' && command && command.length<=160){
    const key=JSON.stringify([session,command]);
    if(recent.has(key))return;
    recent.add(key);
    if(recent.size>256)recent.delete(recent.values().next().value!);
  }
  incident(verification?'task.verification':'task.failure');
}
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
