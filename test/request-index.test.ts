import {it,expect} from 'vitest';
import {requestTitle} from '../src/chat/requestTitle';
import {excerpt,indexMessage} from '../src/chat/requestIndex';
import {emptySessionChat} from '../src/state/chatReducer';
it('uses a request after introductory context, strips code, and caps the title',()=>{expect(requestTitle('Добрый день. Вчера обсуждали разные варианты. Проверь сохранение черновика. Потом обсудим.')).toBe('Проверь сохранение черновика');expect(requestTitle('```\nнужно secret\n```\nДобавь '+ 'поиск '.repeat(100)).length).toBeLessThanOrEqual(96);});
it('matches literal middle substrings case-insensitively and keeps the original spelling',()=>{expect(excerpt('До ПодСВЕТки после','дсвет')).toEqual({before:'До По',match:'дСВЕТ',after:'ки после'});expect(excerpt('test','.*')).toBeUndefined();});
it('does not index reasoning, tools or injected text, even in a matching message',()=>{const s=emptySessionChat();s.messages.a={role:'assistant',id:'a',sessionID:'s',time:{created:1}};const base={sessionID:'s',messageID:'a'};s.partsByMessage.a=['t','r','s'];s.parts={t:{...base,id:'t',type:'text',text:'Видимый ответ'},r:{...base,id:'r',type:'reasoning',text:'hidden'},s:{...base,id:'s',type:'text',text:'injected',synthetic:true}};expect(indexMessage(s,'a')?.text).toBe('Видимый ответ');});
