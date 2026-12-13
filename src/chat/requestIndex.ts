import type { SessionChatState } from '../state/chatReducer';
import {requestTitle} from './requestTitle';

export function indexMessage(slot:SessionChatState,id:string) {
  const msg=slot.messages[id]; if (!msg || (msg.role==='assistant' && msg.summary)) return;
  const parts=(slot.partsByMessage[id]??[]).map(k=>slot.parts[k]).filter(Boolean);
  const text=parts.filter(p=>p.type==='text'&&!p.synthetic&&!p.ignored).map(p=>p.text??'').join('\n').trim();
  if (!text && !(msg.role==='user' && parts.some(p=>p.type==='file'))) return;
  return {id,user:msg.role==='user',time:msg.time.created,text,title:msg.role==='user'?requestTitle(text,parts[0]):''};
}
export function excerpt(text:string, query:string) {
  const at=text.toLowerCase().indexOf(query.toLowerCase()); if(at<0)return;
  return {before:(at>45?'…':'')+text.slice(Math.max(0,at-45),at),match:text.slice(at,at+query.length),after:text.slice(at+query.length,at+query.length+65)+(at+query.length+65<text.length?'…':'')};
}
