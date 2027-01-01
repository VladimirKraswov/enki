// @vitest-environment jsdom
import {afterEach,expect,it,vi} from 'vitest';
import {createElement,act} from 'react';
import {createRoot,type Root} from 'react-dom/client';
import type {AssistantMessage,MessagePart} from '../src/api/types';
const data=vi.hoisted(()=>({parts:{} as Record<string,MessagePart>,partsByMessage:{} as Record<string,string[]>,messageOrder:[] as string[],status:"busy",connected:true,downSince:undefined as number|undefined}));
const updates=vi.hoisted(()=>({revision:0,listeners:new Set<()=>void>()}));
vi.mock('../src/state/store',async()=>{
 const {useSyncExternalStore}=await import('react');
 const subscribe=(listener:()=>void)=>{updates.listeners.add(listener);return()=>{updates.listeners.delete(listener)}};
 const getRevision=()=>updates.revision;
 const state=()=>({chat:{sessions:{s:data}},connection:{phase:'connected',streamState:data.connected?'open':'closed',streamDownSince:data.downSince ?? null}});
 return {useAppState:state,useAppSelector:(select:(state:ReturnType<typeof state>)=>unknown)=>{
  useSyncExternalStore(subscribe,getRevision);
  return select(state());
 },store:{isRunning:()=>true,activityStatus:()=>({type:data.status}),isPiSession:()=>false,isLegacySession:(id:string)=>id==='archive'}};
});
import {AssistantTurnView,UserMessageView} from '../src/components/render';
import {MessageEdit} from '../src/components/MessageEdit';
let root:Root|undefined;
afterEach(()=>{if(root)act(()=>root!.unmount());root=undefined;document.body.innerHTML='';data.parts={};data.partsByMessage={};data.status='busy';data.connected=true;data.downSince=undefined;vi.unstubAllGlobals();});
const message=(id:string,finish='tool-calls'):AssistantMessage=>({id,sessionID:'s',role:'assistant',parentID:'u',finish,time:{created:1000,completed:2000},modelID:'local',tokens:{output:10}});
function parts(id:string,values:Partial<MessagePart>[]) {data.partsByMessage[id]=values.map((p,i)=>{const key=`${id}_${i}`;data.parts[key]={id:key,messageID:id,sessionID:'s',type:'text',...p};return key;});}
function mount(messages:AssistantMessage[],active=false) {
 vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);
 if(!root){const el=document.createElement('div');document.body.append(el);root=createRoot(el);}
 act(()=>root!.render(createElement(AssistantTurnView,{sessionId:'s',messages,active})));
}
const toggle=()=>document.querySelector<HTMLButtonElement>('.turn-progress-toggle')!;
it('shows one skill badge outside collapsed progress only for actual completed loads',()=>{
 const metadata={enkiSkill:{name:'channel-posts',title:'Посты в канал'}};
 const completed={type:'tool' as const,tool:'use_skill',state:{status:'completed' as const,metadata}};
 parts('a',[completed,completed,{type:'tool',tool:'use_skill',state:{status:'error',metadata:{enkiSkill:{name:'failed',title:'Ошибка'}}}},{type:'tool',tool:'read',state:{status:'completed',metadata:{enkiSkill:{name:'manual',title:'Не бейдж'}}}}]);
 parts('b',[{text:'Готов черновик'}]);
 mount([message('a'),message('b','stop')]);
 expect(toggle().getAttribute('aria-expanded')).toBe('false');
 const badges=document.querySelectorAll('.turn-skill-badge');
 expect(badges).toHaveLength(1);
 expect(badges[0].textContent).toBe('Навык: Посты в канал');
 expect(badges[0].closest('[hidden]')).toBeNull();
});
it('shows successful on-demand MCP discovery on folded history, but not failures',()=>{
 parts('a',[{type:'tool',tool:'connect_mcp',state:{status:'completed',metadata:{enkiMcp:{id:'site',title:'Публичный каталог',tools:1}}}},{type:'tool',tool:'connect_mcp',state:{status:'error',metadata:{enkiMcp:{id:'offline',title:'Недоступный'}}}}]);
 parts('b',[{text:'Результат'}]); mount([message('a'),message('b','stop')]);
 const badges=document.querySelector('[aria-label="Подключения по задаче"]');
 expect(toggle().getAttribute('aria-expanded')).toBe('false');
 expect(badges?.textContent).toBe('MCP: Публичный каталог');
 expect(badges?.closest('[hidden]')).toBeNull();
});
it('keeps a substantive answer visible when the model calls a tool afterwards',async()=>{
 // Сценарий владельца: развёрнутый разбор написан до последнего вызова bash,
 // а на экране осталась только короткая финальная фраза.
 const analysis='## Анализ\n\n'+('Подробное предложение по улучшению. '.repeat(20));
 parts('a',[{text:analysis},{type:'tool',tool:'bash',state:{status:'completed',input:{command:'true'},output:'ok'}}]);
 parts('b',[{text:'Жду вашего решения.'}]);
 mount([message('a'),message('b','stop')]);
 await vi.waitFor(()=>expect(document.body.textContent).toContain('Анализ'));
 expect(document.querySelector('.turn-step')?.hasAttribute('hidden')).toBe(false);
 expect(document.body.textContent).toContain('Анализ');
 expect(document.body.textContent).toContain('Подробное предложение по улучшению.');
 expect(document.body.textContent).toContain('Жду вашего решения.');
});

it('leaves the result outside the closed diagnostics and treats log text literally',async()=>{
 parts('a',[{text:'Нашёл причину. Дальше проверю исправление.\n\n```enki-details\nerror fixture <button>not a control</button>\n```'}]); mount([message('a')],true);
 await vi.waitFor(()=>expect(document.querySelector('.progress-details summary')?.textContent).toBe('Технические подробности'));
 const details=document.querySelector<HTMLDetailsElement>('.progress-details')!;
 expect(details.open).toBe(false);expect(details.querySelector('button')).toBeNull();expect(details.querySelector('pre')?.textContent).toContain('<button>');
 expect(document.querySelector('.turn-step .md p')?.closest('details,[hidden]')).toBeNull();
});

it('shows one confirmed checkpoint in the closed active turn, not tool input or guessed success',()=>{
 parts('a',[{type:'tool',tool:'read',state:{status:'completed',input:{path:'/private/project/ChatView.tsx'}}},{type:'tool',tool:'edit',state:{status:'error',error:'failed'}}]);mount([message('a')],true);
 expect(toggle().getAttribute('aria-expanded')).toBe('false');expect(toggle().textContent).toContain('Прочитан файл: ChatView.tsx');expect(toggle().textContent).not.toContain('/private');
 parts('b',[{type:'tool',tool:'bash',state:{status:'completed',input:{command:'private command'},output:'private log'}}]);mount([message('a'),message('b')],true);
 expect(toggle().textContent).toContain('Получен результат команды');expect(toggle().textContent).not.toMatch(/ChatView|private|прошла/);
});

it('keeps only the latest live update on stage and restores earlier notes and tool failures on demand',async()=>{
 parts('a',[{text:'Сначала проверил загрузку.'},{type:'tool',tool:'edit',state:{status:'error',error:'fixture failure'}}]);
 parts('b',[{text:'Нашёл расхождение. Теперь проверяю выход.'}]);mount([message('a'),message('b')],true);
 await vi.waitFor(()=>expect(document.querySelector('[data-message-id="b"]')?.textContent).toContain('проверяю выход'));
 expect(document.querySelector('[data-message-id="a"]')?.hasAttribute('hidden')).toBe(true);
 expect(toggle().textContent).not.toMatch(/Работаю|Ошибок инструментов|продолжение/);expect(toggle().querySelector('.tool-spinner')).toBeNull();
 act(()=>toggle().click());expect(document.querySelector('[data-message-id="a"]')?.hasAttribute('hidden')).toBe(false);expect(toggle().textContent).toContain('Ошибок инструментов: 1');
});

it('renders a completed task with one final copy/footer and readable, expandable progress',async()=>{
 const clipboard=vi.fn().mockResolvedValue(undefined);Object.defineProperty(navigator,'clipboard',{value:{writeText:clipboard},configurable:true});
 parts('a',[{type:'reasoning',text:'Thinking privately'},{text:'Проверяю сборку'},{type:'tool',tool:'bash',state:{status:'completed',title:'npm test',input:{command:'npm test',description:'Проверка тестов'},output:'PASS',time:{start:100,end:101}}}]);
 parts('b',[{text:'## Готово\n\nТесты прошли.'}]);mount([message('a'),message('b','stop')]);
 await vi.waitFor(()=>expect(document.querySelector('.turn-step')?.textContent).toContain('Проверяю сборку'));
 expect(toggle().getAttribute('aria-expanded')).toBe('false');
 // Шаг, где ассистент написал текст, — это содержание, а не скрытый трейс.
 expect(document.querySelector('.turn-step')?.hasAttribute('hidden')).toBe(false);
 expect(document.querySelector('.turn-step')?.textContent).toContain('Проверяю сборку');
 expect(document.querySelectorAll('.message-footer')).toHaveLength(1);expect(document.querySelectorAll('[aria-label="Копировать весь ответ"]')).toHaveLength(1);
 expect(document.querySelectorAll('.turn-footer [aria-label="Озвучить ответ"]')).toHaveLength(1);
 act(()=>toggle().click());expect(document.querySelector('.turn-step')?.hasAttribute('hidden')).toBe(false);
 expect(document.querySelector('.tool .fold-head')?.textContent).toContain('Проверка тестов');expect(document.querySelector('.tool-duration')?.textContent).toBe('<0,1 с');
 expect(document.querySelector('.reasoning button')?.getAttribute('aria-expanded')).toBe('false');
 await act(async()=>(document.querySelector('[aria-label="Копировать весь ответ"]') as HTMLButtonElement).click());
 expect(clipboard).toHaveBeenCalledWith('## Готово\n\nТесты прошли.');
});
it('keeps live history open and existing anchors/folds intact when the final answer arrives',()=>{
 parts('a',[{type:'reasoning',text:'Reasoning'},{text:'Doing work'}]);mount([message('a')],true);
 expect(toggle().getAttribute('aria-expanded')).toBe('false');
 expect(document.querySelector('.reasoning button')?.closest('[hidden]')).not.toBeNull();
 act(()=>toggle().click());act(()=>(document.querySelector('.reasoning button') as HTMLButtonElement).click());
 const step=document.querySelector('[data-scroll-anchor="message:a"]');
 parts('b',[{text:'Final answer'}]);mount([message('a'),message('b','stop')]);
 expect(toggle().getAttribute('aria-expanded')).toBe('true');expect(document.querySelector('[data-scroll-anchor="message:a"]')).toBe(step);
 expect(document.querySelector('.reasoning button')?.getAttribute('aria-expanded')).toBe('true');
});
it('keeps explicit collapse through updates while surfacing tool errors and aborted/budget-limited turns',()=>{
 parts('a',[{type:'tool',tool:'bash',state:{status:'error',error:'FAIL'}}]);mount([message('a')],true);
 act(()=>toggle().click());act(()=>toggle().click());parts('b',[{text:'Partial answer'}]);mount([message('a'),{...message('b','length')}]);
 expect(toggle().getAttribute('aria-expanded')).toBe('false');expect(toggle().textContent).toContain('Ошибок инструментов: 1');
 expect(document.querySelector('.finish-note')?.closest('[hidden]')).toBeNull();expect(document.querySelector('.turn-answer')).toBeNull();
 mount([message('a'),{...message('b','stop'),error:{name:'MessageAbortedError'}}]);
 expect(document.querySelector('[role="alert"]')?.textContent).toBe('Ответ остановлен.');expect(document.querySelector('[role="alert"]')?.closest('[hidden]')).toBeNull();
});
it('does not keep an abort banner after a later assistant step continues the turn',async()=>{
 parts('a',[{text:'Начало ответа'}]);
 parts('b',[{text:'Продолжение после остановки'}]);
 mount([{...message('a'),error:{name:'MessageAbortedError'}},message('b','stop')]);
 await vi.waitFor(()=>expect(document.body.textContent).toContain('Продолжение после остановки'));
 expect(document.querySelector('[role="alert"]')).toBeNull();
 expect(document.body.textContent).not.toContain('Ответ остановлен');
 expect(document.body.textContent).toContain('Продолжение после остановки');
});

it('does not show a final copy or phantom whitespace for an in-progress tool-only step',()=>{
 parts('a',[{type:'step-start'},{text:'\n\n'},{type:'tool',tool:'bash',state:{status:'running'}},{type:'step-finish'}]);mount([{...message('a'),time:{created:1000},finish:undefined}],true);
 expect(toggle().getAttribute('aria-expanded')).toBe('false');act(()=>toggle().click());
 expect(document.querySelectorAll('.msg-assistant > [data-scroll-anchor]')).toHaveLength(1);
 expect(document.querySelector('.message-footer')).toBeNull();expect(document.querySelector('.turn-answer')).toBeNull();
});
it('leaves live command status to ExecutionCard while the disclosure describes history',()=>{
 parts('a',[{type:'tool',tool:'bash',state:{status:'running',time:{start:1000}}}]);
 mount([message('a')],true);
 expect(toggle().getAttribute('aria-expanded')).toBe('false');
 expect(toggle().textContent).toBe('›Ход работы');expect(toggle().querySelector('.tool-spinner')).toBeNull();
 parts('a',[{type:'tool',tool:'bash',state:{status:'completed',time:{start:1000,end:2000}}}]);
 mount([{...message('a')}],true);
 expect(toggle().textContent).not.toContain('Выполняю команду');
});
it('restores the user disclosure state when returning to a conversation',()=>{
 const progressState:Record<string,boolean>={};parts('a',[{text:'Reading progress'}]);
 mount([message('a')],true);
 act(()=>root!.render(createElement(AssistantTurnView,{sessionId:'s',messages:[message('a')],active:true,progressState,progressKey:'turn:u'})));
 expect(progressState['turn:u']).toBe(false);act(()=>toggle().click());expect(progressState['turn:u']).toBe(true);
 act(()=>root!.unmount());root=undefined;
 parts('b',[{text:'Done'}]);mount([message('a'),message('b','stop')]);
 // A different key simulates the conversation component remount on navigation.
 act(()=>root!.render(createElement(AssistantTurnView,{key:'restored',sessionId:'s',messages:[message('a'),message('b','stop')],progressState,progressKey:'turn:u'})));
 expect(toggle().getAttribute('aria-expanded')).toBe('true');
 act(()=>toggle().click());expect(progressState['turn:u']).toBe(false);
});
it('keeps internal compaction summaries folded and never calls them unfinished answers',()=>{
 parts('summary',[{text:'Large internal checkpoint'}]);mount([{...message('summary','stop'),summary:true}]);
 expect(toggle().textContent).toContain('Сжатие контекста');expect(toggle().getAttribute('aria-expanded')).toBe('false');
 expect(document.querySelector('.turn-step')?.hasAttribute('hidden')).toBe(true);
 expect(document.querySelector('[aria-label="Копировать незавершённый ответ"]')).toBeNull();
 expect(document.querySelector('[aria-label="Копировать сводку"]')).not.toBeNull();
});

it("historical unfinished tools do not claim execution when the server is idle",()=>{
 parts('a',[{type:'tool',tool:'bash',state:{status:'running'}}]);
 mount([message('a','stop')]);
 expect(document.querySelector('.tool-spinner')).toBeNull();
 expect(document.body.textContent).toContain('выполнение не подтверждено сервером');
});

it('unfinished historical tools need a busy server, and only a stalled stream withdraws confirmation',()=>{
 parts('a',[{type:'tool',tool:'bash',state:{status:'running'}}]);
 const unfinished={...message('a'),finish:undefined,time:{created:1000}};
 data.status='idle';mount([unfinished]);expect(document.querySelector('.tool-spinner')).toBeNull();
 expect(document.body.textContent).toContain('выполнение не подтверждено сервером');
 // Короткое переподключение не отменяет подтверждение: инструмент ещё выполняется.
 data.status='busy';data.connected=false;data.downSince=Date.now();mount([{...unfinished}],true);
 expect(document.body.textContent).toContain('выполняется');
 // Затяжной простой — честное «нет связи».
 data.downSince=Date.now()-60_000;mount([{...unfinished}],true);expect(document.querySelector('.tool-spinner')).toBeNull();
 expect(document.body.textContent).toContain('статус не подтверждён: нет связи');
});

it('a correction renders as a labelled compact note, ordinary user messages stay ordinary',()=>{
 vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);
 parts('u',[{text:'Учитывай Windows',metadata:{arvelaSteering:1}},{text:'hidden guidance',synthetic:true}]);
 const el=document.createElement('div');document.body.append(el);root=createRoot(el);
 const message={id:'u',sessionID:'s',role:'user' as const,time:{created:1000}};
 act(()=>root!.render(createElement(UserMessageView,{message})));
 expect(el.querySelector('.user-message-steering')).not.toBeNull();expect(el.textContent).toContain('Уточнение');expect(el.textContent).not.toContain('hidden guidance');
 act(()=>{
  parts('u',[{text:'Новая задача'}]);
  updates.revision++;
  for(const notify of updates.listeners)notify();
 });
 expect(el.querySelector('.user-message-steering')).toBeNull();expect(el.textContent).not.toContain('Уточнение');
});
// Regression: the edit action was hidden for EVERY chat by a constant
// isPiSession()===true; only read-only archives lack it now.
it('a live sent message offers "edit in a new branch"; a read-only archive does not',()=>{
 vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);
 parts('u',[{text:'Сделай отчёт'}]);
 const el=document.createElement('div');document.body.append(el);root=createRoot(el);
 act(()=>root!.render(createElement(UserMessageView,{message:{id:'u',sessionID:'s',role:'user' as const,time:{created:1000}}})));
 const edit=el.querySelector<HTMLButtonElement>('[aria-label="Редактировать сообщение"]');
 expect(edit).not.toBeNull();
 expect(edit!.disabled).toBe(true); // the mocked chat is running: wait for it to finish
 act(()=>root!.render(createElement(MessageEdit,{message:{id:'u',sessionID:'archive',role:'user' as const,time:{created:1000}},text:'x'})));
 expect(el.querySelector('[aria-label="Редактировать сообщение"]')).toBeNull();
});
it('does not parse or mount folded historical steps until opened, then preserves their local state',()=>{
 // Ленивый монтаж проверяем на шаге без текста: такие шаги остаются свёрнутыми.
 parts('a',[{type:'tool',tool:'bash',state:{status:'completed',input:{command:'npm test'},output:'```js\nconst hidden = 1;\n```'}}]);parts('b',[{text:'Final'}]);
 mount([message('a'),message('b','stop')]);
 expect(document.querySelector('.turn-step .md')).toBeNull();
 expect(document.querySelector('.turn-step')?.hasAttribute('hidden')).toBe(true);
 act(()=>toggle().click());
 expect(document.querySelector('.turn-step .tool')).not.toBeNull();
 act(()=>toggle().click());act(()=>toggle().click());
 expect(document.querySelector('.turn-step .tool')).not.toBeNull();
});
it('does not serialize a large tool input while its card is closed',()=>{
 const serialize=vi.fn(()=>({command:'large data'}));
 parts('a',[{type:'tool',tool:'bash',state:{status:'completed',input:{toJSON:serialize},output:'PASS'}}]);
 mount([message('a')],true);
 act(()=>toggle().click());expect(serialize).not.toHaveBeenCalled();
 act(()=>(document.querySelector('.tool .fold-head') as HTMLButtonElement).click());
 expect(serialize).toHaveBeenCalledOnce();expect(document.querySelector('.fold-body')?.textContent).toContain('large data');
});

it('a new active request cannot revive pending tools from an older turn',()=>{
 parts('old',[{type:'tool',tool:'bash',state:{status:'running',time:{start:1000}}}]);
 data.status='busy';data.connected=true;
 mount([{...message('old'),time:{created:1000}}],false);
 expect(document.querySelector('.tool-spinner')).toBeNull();
 expect(document.querySelector('.tool-activity')).toBeNull();
 expect(document.body.textContent).toContain('выполнение не подтверждено сервером');
});

it('keeps recovered model errors in one disclosure instead of flooding successful work with alerts',async()=>{
 const failures=['a','b'].map(id=>({...message(id,'error'),error:{name:'ProviderError',message:'Connection error.'}}));
 parts('a',[{text:'Текст до обрыва'}]);
 parts('done',[{text:'Продолжаю работу'},{type:'tool',tool:'bash',state:{status:'completed',input:{command:'true'},output:'ok'}}]);
 mount([...failures,message('done')],true);
 await vi.waitFor(()=>expect(document.querySelector('.recovered-model-errors')).not.toBeNull());
 expect(document.querySelectorAll('.msg-error')).toHaveLength(0);
 expect(document.querySelector('.recovered-model-errors summary')?.textContent).toContain('сбоев: 2');
 expect(document.querySelectorAll('.recovered-model-errors p')).toHaveLength(2);
 expect(document.body.textContent).toContain('Текст до обрыва');
 // A new, still unresolved failure must remain a current alert.
 const current={...message('current','error'),error:{name:'ProviderError',message:'Connection error.'}};
 mount([...failures,message('done'),current]);
 expect(document.querySelectorAll('.msg-error')).toHaveLength(1);
 expect(document.querySelectorAll('.recovered-model-errors p')).toHaveLength(2);
});

it('groups four OpenAI timeout errors with nested abort code and keeps the partial text',()=>{
 const failures=Array.from({length:4},(_,i)=>({...message(`timeout${i}`,'error'),providerID:'kz-codex',error:{name:'ProviderError',message:'Request timed out.: This operation was aborted (20)'}}));
 parts('timeout0',[{text:'Успел проверить'}]);mount(failures);
 expect(document.querySelectorAll('.msg-error')).toHaveLength(1);
 expect(document.body.textContent).toContain('Попыток: 4');expect(document.body.textContent).toContain('Успел проверить');
});

it('groups consecutive mixed transport failures even after successful tool steps',()=>{
 const providerID='kz-codex';
 parts('tools',[{type:'tool',tool:'bash',state:{status:'completed',output:'done'}}]);
 const failures=['Request timed out.','fetch failed','fetch failed','fetch failed'].map((text,i)=>
  ({...message(`retry${i}`,'error'),providerID,error:{name:'ProviderError',message:text}}));
 mount([{...message('tools'),providerID},...failures]);
 expect(document.querySelectorAll('.msg-error')).toHaveLength(1);
 expect(document.querySelector('.msg-error')?.textContent).toContain('Попыток: 4');
 expect(document.querySelector('.model-attempt-details')?.textContent).toContain('вовремя');
 expect(document.querySelector('.tool')).not.toBeNull();
});
it('shows one SDK transport failure with the real retry count but preserves distinct failures',async()=>{
 const failures=['a','b','c','d'].map(id=>({...message(id,'error'),error:{name:'ProviderError',message:'Connection error.'}}));
 mount(failures);
 expect(document.querySelectorAll('.msg-error')).toHaveLength(1);
 expect(document.body.textContent).toContain('Попыток: 4');
 parts('a',[{text:'Partial output that must survive'}]);mount(failures.map(m=>({...m})));
 await vi.waitFor(()=>expect(document.body.textContent).toContain('Partial output that must survive'));
 expect(document.querySelectorAll('.msg-error')).toHaveLength(1);
 expect(document.querySelectorAll('.model-attempt-details li')).toHaveLength(4);
 expect(document.body.textContent).toContain('Partial output that must survive');
});
