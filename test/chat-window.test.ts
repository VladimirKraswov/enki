// @vitest-environment jsdom
import {act,createElement,useMemo,useSyncExternalStore} from 'react';
import {createRoot} from 'react-dom/client';
import {afterEach,expect,it,vi} from 'vitest';
import {selectedSnapshot,shallowEqual} from '../src/state/notifications';
const fixture=vi.hoisted(()=>({state:null as any,listeners:new Set<()=>void>(),userRenders:0, groups:0}));
vi.mock('../src/chat/turns', async importOriginal => {
 const original = await importOriginal<typeof import('../src/chat/turns')>();
 return { ...original, groupConversation: (messages: Parameters<typeof original.groupConversation>[0]) => {
  fixture.groups++; return original.groupConversation(messages);
 } };
});
vi.mock('../src/state/store',()=>({
 useAppState:()=>useSyncExternalStore(cb=>{fixture.listeners.add(cb);return()=>fixture.listeners.delete(cb);},()=>fixture.state),
 useAppSelector:(select:(state:any)=>object)=>{
  const snapshot=useMemo(()=>selectedSnapshot(()=>fixture.state,select,shallowEqual),[select]);
  return useSyncExternalStore(cb=>{fixture.listeners.add(cb);return()=>fixture.listeners.delete(cb);},snapshot);
 },
 // Mirrors the actual store port ChatView uses (single runtime: engine tag 'pi';
 // isLegacySession decides whether live stream status applies).
 store:{get state(){return fixture.state;},pendingInteraction:()=>fixture.state?.pending??({permissions:[],questions:[]}),setConversationAtBottom:()=>{},engineIdFor:()=> 'pi',handoffOrigin:()=>null,isPiSession:()=>true,notSent:new Map(),dismissNotSent:()=>{},returnNotSent:async()=>{},
 isLegacySession:(id:string|null)=>!!id&&!!fixture.state?.legacy?.includes(id),isProjectless:()=>false,
 setUi:(patch:any)=>{fixture.state={...fixture.state,ui:{...fixture.state.ui,...patch}};for(const cb of fixture.listeners)cb();}},
}));
vi.mock('../src/components/WorkspacePicker',()=>({WorkspacePicker:()=>null}));
vi.mock('../src/components/render',()=>({
 UserMessageView:({message}:any)=>{fixture.userRenders++;return createElement('span',{'data-scroll-anchor':message.id},message.id);},
 AssistantTurnView:({messages,active}:any)=>createElement('span',{'data-active':active},messages.map((m:any)=>m.id).join(' ')),
 PermissionCard:()=>null,QuestionCard:()=>null,
}));
import {ChatView} from '../src/components/ChatView';
import {emptySessionChat,type SessionChatState} from '../src/state/chatReducer';
// Faithful SessionChatState (the reducer's own empty slot): every message has its
// text part recorded in `parts` + `partsByMessage`, exactly as the reducer stores it.
function append(slot:SessionChatState,id:string){slot.messageOrder.push(id);slot.messages[id]={id,sessionID:'s',role:'user',time:{created:1}} as any;slot.parts[id+':t']={id:id+':t',messageID:id,sessionID:'s',type:'text',text:id} as any;slot.partsByMessage[id]=[id+':t'];}
function chat(prefix:string,n:number):SessionChatState{const slot={...emptySessionChat(),status:{type:'busy'} as const};for(let i=0;i<n;i++)append(slot,prefix+i);return slot;}
let cleanup=()=>{};
afterEach(()=>{cleanup();vi.unstubAllGlobals();document.body.innerHTML='';fixture.listeners.clear();});
it('keeps the live tail on tiny upward gestures over a folded turn, with explicit access to older steps',async()=>{
 vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);vi.stubGlobal('ResizeObserver',class{observe(){}disconnect(){}});
 const a=chat('fold',400);
 for(const id of a.messageOrder.slice(-198))Object.assign(a.messages[id],{role:'assistant',parentID:'one'});
 fixture.state={prefs:{endpoint:'test'},directory:'fixture',activeSessionId:'fold',chat:{sessions:{fold:a}},ui:{},connection:{streamState:'open'},historyCursors:{},olderExhausted:{}};
 const el=document.createElement('div');document.body.append(el);const root=createRoot(el);cleanup=()=>act(()=>root.unmount());
 act(()=>root.render(createElement(ChatView)));
 const scroll=el.querySelector<HTMLElement>('.chat-scroll')!;
 Object.defineProperties(scroll,{clientHeight:{value:876},scrollHeight:{value:876}});
 const last=()=>el.querySelector<HTMLElement>('[data-message-ids]:last-of-type')?.dataset.messageIds?.split(' ').at(-1);
 for(const deltaY of [-5,-6,-1]){
  await act(async()=>{scroll.dispatchEvent(new WheelEvent('wheel',{deltaY,bubbles:true}));await new Promise(r=>requestAnimationFrame(r));});
  expect(last()).toBe('fold399');
 }
 const button=el.querySelector<HTMLButtonElement>('.history-previous-steps');expect(button).toBeTruthy();
 act(()=>button!.click());expect(last()).not.toBe('fold399');
 act(()=>el.querySelector<HTMLButtonElement>('.jump-latest')!.click());expect(last()).toBe('fold399');
});
it('does not render visible rows for an unrelated chat delta',()=>{
 vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);vi.stubGlobal('ResizeObserver',class{observe(){}disconnect(){}});
 const visible=chat('visible',60),other=chat('other',4);
 fixture.state={prefs:{endpoint:'test'},directory:'fixture',activeSessionId:'a',chat:{sessions:{a:visible,b:other}},ui:{},connection:{streamState:'open'},historyCursors:{},olderExhausted:{}};
 const el=document.createElement('div');document.body.append(el);const root=createRoot(el);cleanup=()=>act(()=>root.unmount());
 act(()=>root.render(createElement(ChatView)));
 const before=fixture.userRenders;
 act(()=>{append(other,'new');fixture.state={...fixture.state};for(const cb of fixture.listeners)cb();});
 expect(fixture.userRenders).toBe(before);
 expect(el.querySelectorAll('.history-message')).toHaveLength(60);
});
it('does not regroup a 20,000-message chat for streaming part updates', () => {
 vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);vi.stubGlobal('ResizeObserver',class{observe(){}disconnect(){}});
 const a=chat('a',20000);
 fixture.state={prefs:{endpoint:'test'},directory:'fixture',activeSessionId:'a',chat:{sessions:{a}},ui:{},connection:{streamState:'open'},historyCursors:{},olderExhausted:{}};
 const el=document.createElement('div');document.body.append(el);const root=createRoot(el);cleanup=()=>act(()=>root.unmount());
 act(()=>root.render(createElement(ChatView)));
 const before = fixture.groups;
 const publish = () => act(()=>{fixture.state={...fixture.state,chat:{sessions:{a:{...a}}}};for(const cb of fixture.listeners)cb();});
 for(let i=0;i<100;i++){a.parts['a19999:t']={...a.parts['a19999:t'],text:String(i)};publish();}
 expect(fixture.groups).toBe(before);
 append(a,'new-header');a.messageRevision=(a.messageRevision??0)+1;publish();
 expect(fixture.groups).toBe(before+1);
 expect(el.textContent).toContain('new-header');
});
it('replaces the working spinner with an attention status while a user answer is pending',()=>{
 vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);vi.stubGlobal('ResizeObserver',class{observe(){}disconnect(){}});
 fixture.state={prefs:{endpoint:'test'},directory:'fixture',activeSessionId:'a',chat:{sessions:{a:chat('a',3)}},ui:{},connection:{streamState:'open'},historyCursors:{},olderExhausted:{},pending:{permissions:[],questions:[{id:'q'}]}};
 const el=document.createElement('div');document.body.append(el);const root=createRoot(el);cleanup=()=>act(()=>root.unmount());
 act(()=>root.render(createElement(ChatView)));
 expect(el.querySelector('.waiting-for-user')?.textContent).toBe('Ожидает вашего ответа');
 expect(el.querySelector('.status-line .tool-spinner')).toBeNull();expect(el.textContent).not.toContain('Агент работает');
 act(()=>{fixture.state={...fixture.state,pending:{permissions:[],questions:[]}};for(const cb of fixture.listeners)cb();});
 expect(el.querySelector('.waiting-for-user')).toBeNull();expect(el.querySelector('.status-line .tool-spinner')).not.toBeNull();
});
it('mounts bounded tails across live growth and repeated chat switches, and preserves reading/reveal/navigation',()=>{
 vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);vi.stubGlobal('ResizeObserver',class{observe(){}disconnect(){}});
 const a=chat('a',20000),b=chat('b',5000);
 fixture.state={prefs:{endpoint:'test'},directory:'fixture',activeSessionId:'a',chat:{sessions:{a,b}},ui:{},connection:{streamState:'open'},historyCursors:{},olderExhausted:{}};
 const el=document.createElement('div');document.body.append(el);const root=createRoot(el);cleanup=()=>act(()=>root.unmount());
 act(()=>root.render(createElement(ChatView)));
 const ids=()=>Array.from(el.querySelectorAll<HTMLElement>('[data-message-ids]'),x=>x.dataset.messageIds);
 const publish=(patch:any)=>act(()=>{fixture.state={...fixture.state,...patch};for(const cb of fixture.listeners)cb();});
 const click=(label:string)=>act(()=>{const button=Array.from(el.querySelectorAll('button')).find(x=>(x.textContent??'').includes(label));expect(button).toBeTruthy();button!.click();});
 expect(ids()).toHaveLength(60);expect(ids()[0]).toBe('a19940');
 for(let n=0;n<100;n++){append(a,'live'+n);publish({});expect(ids()).toHaveLength(60);}
 for(let n=0;n<10;n++){publish({activeSessionId:'b'});expect(ids()).toHaveLength(60);publish({activeSessionId:'a'});expect(ids()).toHaveLength(60);}
 const wheel=(dy:number)=>act(()=>{el.querySelector('.chat-scroll')!.dispatchEvent(new WheelEvent('wheel',{deltaY:dy,bubbles:true}));});
 expect(el.querySelector('.history-more')).toBeNull();wheel(-100);expect(ids()).toHaveLength(120);const first=ids()[0];
 append(a,'another');publish({});expect(ids()[0]).toBe(first);expect(ids()).toHaveLength(120);
 publish({activeSessionId:'b'});publish({activeSessionId:'a'});expect(ids()[0]).toBe(first);expect(ids()).toHaveLength(120);
 publish({ui:{revealMessage:{sessionID:'a',directory:'fixture',server:'test',messageID:'a500'}}});expect(ids()[0]).toBe('a440');expect(document.activeElement?.getAttribute('data-message-ids')).toBe('a500');
 wheel(100);expect(ids()[0]).toBe('a480');expect(ids()).toHaveLength(120);
 click('Вниз');expect(ids()).toHaveLength(60);expect(ids().at(-1)).toBe('another');
});
it('does not show a terminal banner while the same session is busy again',()=>{
 vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);vi.stubGlobal('ResizeObserver',class{observe(){}disconnect(){}});
 const a=chat('a',1);a.lastError='Ответ остановлен.';
 fixture.state={prefs:{endpoint:'test'},directory:'fixture',activeSessionId:'a',chat:{sessions:{a}},ui:{},connection:{streamState:'open'},historyCursors:{},olderExhausted:{}};
 const el=document.createElement('div');document.body.append(el);const root=createRoot(el);cleanup=()=>act(()=>root.unmount());
 act(()=>root.render(createElement(ChatView)));
 expect(el.querySelector('.msg-error')).toBeNull();
 a.status={type:'idle'};
 act(()=>root.render(createElement(ChatView)));
 expect(el.querySelector('.msg-error')?.textContent).toContain('Ответ остановлен');
 const button=[...el.querySelectorAll('button')].find(b=>b.textContent==='Понятно');
 expect(button).toBeTruthy();act(()=>button!.click());
 expect(el.querySelector('.msg-error')).toBeNull();expect(a.lastError).toBe('Ответ остановлен.');
 // A new outcome with the same wording must not inherit this dismissal.
 a.lastOutcome={commandID:'new-command',state:'failed',reason:'error',error:'Ответ остановлен.'};
 act(()=>root.render(createElement(ChatView)));expect(el.querySelector('.msg-error')?.textContent).toContain('Ответ остановлен');
});

it('a broken stream marks a live chat unconfirmed, never a read-only legacy archive',()=>{
 vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);vi.stubGlobal('ResizeObserver',class{observe(){}disconnect(){}});
 fixture.state={prefs:{endpoint:'test'},directory:'fixture',activeSessionId:'a',chat:{sessions:{a:chat('a',3),old:chat('old',3)}},ui:{},connection:{streamState:'reconnecting',streamDownSince:Date.now()-60_000},historyCursors:{},olderExhausted:{},legacy:['old']};
 const el=document.createElement('div');document.body.append(el);const root=createRoot(el);cleanup=()=>act(()=>root.unmount());
 act(()=>root.render(createElement(ChatView)));
 expect(el.querySelector('.status-line[role="alert"]')).toBeTruthy();
 act(()=>{fixture.state={...fixture.state,activeSessionId:'old'};for(const cb of fixture.listeners)cb();});
 expect(el.querySelector('.status-line[role="alert"]')).toBeNull();
 expect(Array.from(el.querySelectorAll<HTMLElement>('[data-message-ids]'),x=>x.dataset.messageIds)).toEqual(['old0','old1','old2']);
});
// A busy slot seen through a broken stream (or failed status check) is not
// confirmed running: the alert replaces the "working" spinner, never both.
it('an unconfirmed live chat shows the alert instead of the working spinner',()=>{
 vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);vi.stubGlobal('ResizeObserver',class{observe(){}disconnect(){}});
 fixture.state={prefs:{endpoint:'test'},directory:'fixture',activeSessionId:'a',chat:{sessions:{a:chat('a',3)}},ui:{},connection:{streamState:'reconnecting',streamDownSince:Date.now()-60_000},historyCursors:{},olderExhausted:{}};
 const el=document.createElement('div');document.body.append(el);const root=createRoot(el);cleanup=()=>act(()=>root.unmount());
 const publish=(connection:any)=>act(()=>{fixture.state={...fixture.state,connection};for(const cb of fixture.listeners)cb();});
 // Свежий разрыв не пугает: короткое переподключение проходит молча.
 publish({streamState:'reconnecting',streamDownSince:Date.now()});
 act(()=>root.render(createElement(ChatView)));
 expect(el.querySelector('.status-line[role="alert"]')).toBeNull();
 expect(el.querySelector('.status-line[role="status"]')?.textContent).toContain('Агент работает');
 // Простой дольше паузы — предупреждение правдиво.
 publish({streamState:'reconnecting',streamDownSince:Date.now()-60_000});
 act(()=>root.render(createElement(ChatView)));
 expect(el.querySelector('.status-line[role="alert"]')?.textContent).toContain('Выполнение не подтверждено');
 expect(el.textContent).not.toContain('Агент работает');
 publish({streamState:'open'});
 expect(el.querySelector('.status-line[role="alert"]')).toBeNull();
 expect(el.querySelector('.status-line[role="status"]')?.textContent).toContain('Агент работает');
 publish({streamState:'open',statusError:'нет доступа'});
 expect(el.querySelector('.status-line[role="alert"]')?.textContent).toContain('Не удалось проверить состояние чата: нет доступа');
 expect(el.textContent).not.toContain('Агент работает');
});
