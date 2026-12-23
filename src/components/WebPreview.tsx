import {safeExternalUrl} from '../util/markdown';
export function WebPreview({output}:{output:unknown}){
  if(typeof output!=='string'||output.length>4096)return null;
  let v;try{v=JSON.parse(output);}catch{return null;}
  if(typeof v?.url!=='string'||typeof v.title!=='string'||typeof v.id!=='string'||!Number.isSafeInteger(v.rev)||!/^[a-f0-9]{32}$/.test(v.id))return null;
  const link=safeExternalUrl(v.url);if(!link||!link.startsWith('https://')||new URL(link).pathname!==`/preview/${v.id}/latest/`)return null;
  return <div className="kv"><span>{v.title.slice(0,100)} · №{v.rev}</span><a className="btn small" href={link} onClick={e=>{
    e.preventDefault();void import('@tauri-apps/plugin-opener').then(x=>x.openUrl(link)).catch(()=>window.open(link,'_blank','noopener,noreferrer'));
  }}>Открыть сайт ↗</a></div>;
}
