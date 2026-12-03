import { useState } from 'react';
import { standardSince,setStandardSharing } from '../memory/lessonSync';
import { store } from '../state/store';
import { projects, type ProjectScope } from '../memory/projects';
import { digest, memoryWrite, portableText, type MemoryEntry } from '../memory/client';

type Lesson = {id:string;text:string};
export function LessonTransfer({scope,project,entries,refresh}:{scope:ProjectScope;project:string;entries:MemoryEntry[];refresh:()=>Promise<void>}) {
  const [lessons,setLessons]=useState<Lesson[]|null>(null),[draft,setDraft]=useState<{lesson:Lesson;text:string;id:string}|null>(null);
  const [automatic,setAutomatic]=useState(()=>!!standardSince(scope,project));
  const [busy,setBusy]=useState(false),[notice,setNotice]=useState('');
  const backend=()=>{const state=store.getSnapshot(), b=store.maybeBackend();
    if(!b || state.directory!==scope.directory || (state.prefs.workspaceKey??state.prefs.endpoint)!==scope.server) throw Error('Проект изменился. Откройте память нужного проекта.');return b;};
  const run=async(f:()=>Promise<void>)=>{setBusy(true);setNotice('');try{await f();}catch(e){setNotice(String(e));}finally{setBusy(false);}};
  const load=()=>run(async()=>{const rows=await backend().client.request<Lesson[]>('GET','/learning/lessons',{query:{directory:scope.directory}});setLessons(rows);setDraft(null);});
  const share=()=>run(async()=>{
    if(!draft)return; backend(); const binding=await projects.get(scope); if(binding?.projectID!==project)throw Error('Привязка памяти изменилась.');
    const text=portableText(draft.text,500).trim(); if(!text)throw Error('Пустой урок не отправляется.');
    const anchor=await digest(`lesson:${draft.lesson.id}`);
    if(entries.some(e=>e.source.anchor===anchor)){setNotice('Этот урок уже передан. Проверьте существующую запись.');return;}
    await memoryWrite(scope,{action:'save',expected:null,entry:{id:draft.id,project,kind:'runbook',title:text.slice(0,100),text,source:{anchor,revision:1,digest:await digest(text),engine:'pi',accepted:true},expiresAt:Date.now()+90*86400000}});
    setDraft(null);setNotice('Урок передан в Hub как кандидат. После одобрения его найдут устройства этого проекта.');await refresh();
  });
  return <fieldset disabled={busy}><legend>Уроки этого проекта</legend><label className="lesson-sync-toggle"><input type="checkbox" checked={automatic} onChange={e=>{try{setStandardSharing(scope,project,e.target.checked);setAutomatic(e.target.checked);}catch{setNotice('Не удалось сохранить настройку.');}}}/>Передавать новые типовые уроки в Hub</label><p className="context-note">Только встроенные советы по сбоям, пока проект открыт. Свободный текст и старые уроки — только после просмотра. Записи появляются как кандидаты, не как инструкции.</p><button className="btn small" onClick={()=>void load()}>Показать локальные уроки</button>
    {lessons && <label>Урок для переноса<select aria-label="Урок для переноса" value={draft?.lesson.id??''} onChange={e=>{const lesson=lessons.find(x=>x.id===e.target.value);setDraft(lesson?{lesson,text:portableText(lesson.text,500),id:lesson.id}:null);setNotice('');}}><option value="">{lessons.length?'Выберите урок…':'Нет сохранённых уроков'}</option>{lessons.map(l=><option key={l.id} value={l.id}>{l.text.slice(0,100)}</option>)}</select></label>}
    {draft && <><label>Текст для Hub<textarea value={draft.text} maxLength={500} onChange={e=>setDraft({...draft,text:e.target.value})}/></label><p className="context-note">Удалите личные сведения. Передаётся только выбранная запись, не история чата.</p><button className="btn small" disabled={!draft.text.trim()} onClick={()=>void share()}>Передать кандидата в Hub</button></>}
    {notice&&<p role="status">{notice}</p>}</fieldset>;
}
