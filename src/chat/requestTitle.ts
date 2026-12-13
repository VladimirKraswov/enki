import type { MessagePart } from '../api/types';

const request = /(?:^|\s)(?:прошу|нуж(?:но|ен|на)|хочу|давай|сдела(?:й|ть)|добав(?:ь|ить)|исправ(?:ь|ить)|прове(?:рь|рить)|най(?:ди|ти)|обнови|реализуй|почему|как\s|implement\b|fix\b|please\b|add\b)/iu;
const cached=new WeakMap<MessagePart,{text:string;title:string}>();
/** One extractive sentence from the request, without changing the text sent to the agent. */
export function requestTitle(text: string, key?:MessagePart) {
  const prior=key&&cached.get(key);if(prior?.text===text)return prior.title;
  const chunks = text.replace(/```[\s\S]*?(?:```|$)/g,' ').split(/(?:[.!?](?=\s|$)|\n)+/u).map(s=>s.trim()).filter(Boolean);
  const chosen = (chunks.find(s=>request.test(s)) ?? chunks.find(s=>s.length>12) ?? chunks[0] ?? 'Запрос с вложением').replace(/\s+/g,' ');
  const title=chosen.length <= 96 ? chosen : chosen.slice(0,93).replace(/\s+\S*$/,'')+'…';
  if(key)cached.set(key,{text,title});return title;
}
