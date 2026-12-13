import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import type {Database} from '../store/db.ts';
import type {FinishGoal} from './finish-goal.ts';
import {reviewGap,reviewMessage,selectPlaybook,type ReviewMode} from './playbooks.ts';
import type {SdkAssistantMessage,SdkExtension} from '../sdk/adapter.ts';

export type TaskScope = {db: Database; host:string; directory:string; session:string};
type Snapshot = ReturnType<FinishGoal['checkpoint']>;
type Kind = 'write'|'test'|'build'|'publication'|'installation'|'unknown';
type Proof = {operation:string; command:string; at:number; kind:Kind; result:'ok'|'failed'|'unknown'; version:number; revision:number; target?:string; digest?:string};
type State = {schema:1; host:string; session:string; directory:string; id:string; revision:number; command:string; objective:string;
  constraints:string[]; changes:string[]; requirements:string[]; hypotheses:string[]; goal?:Snapshot; status:string;
  version:number; proofs:Proof[]; files:Record<string,string>; incomplete:boolean; pending:string[]};
const hash=(s:string|Buffer)=>createHash('sha256').update(s).digest('hex');
const key=(session:string)=>`task-v1:${session}`;
const clip=(s:string,n=640)=>s.length<=n?s:s.slice(0,n/2)+' … '+s.slice(-n/2);
const analysisOnly=(s:string)=>/(?:^|[\n.,;:!?]\s*|^\s*)(?:только (?:анализ|план|ответ|ревью)|без (?:изменений|правок|действий)|не вноси изменения)(?:$|[\s.,;:!?])/iu.test(s);
const constraints=(s:string)=>s.split(/[\n.!?]+/u).filter(t=>/(?:^|\s)(?:не |нельзя|запрещ|только |без )/iu.test(t)).slice(-8).map(t=>clip(t.trim(),240));
const continuation=/^(?:продолжи(?:ть|те)?|продолжай|возобнови)(?:\s+(?:работу|задачу|выполнение|до конца))?[.!…\s]*$/iu;
const test=/^(?:npm (?:run )?test(?::[\w-]+)?|pnpm (?:run )?test|yarn test|cargo test|node --test|(?:npx |node_modules\/\.bin\/)?vitest run|python3? -m (?:unittest|pytest)|pytest|go test)(?: [\w@.:/=-]+)*$/u;
const build=/^(?:npm run build|pnpm build|cargo build|go build)(?: [\w@.:/=-]+)*$/u;
function classify(name:string,input:Record<string,unknown>):Kind|undefined {
  if(['write','edit','safe_edit'].includes(name))return 'write';
  if(name==='hub_remote'&&input.kind==='update.apply')return 'installation';
  if(name==='desktop_updates'&&input.action==='apply')return 'installation';
  if(name!=='bash'&&name!=='powershell')return;
  const cmd=String(input.command??'').trim();
  if(test.test(cmd) && !/(?:^| )(?:--help|--version|--listTests|--list|--dry-run|--collect-only|--no-run|--passWithNoTests)(?: |$)/.test(cmd))return 'test';
  if(build.test(cmd))return 'build';
  if(/^npm run release:local -- stable$/.test(cmd))return 'publication';
  return 'unknown';
}
// Only inspect files already touched by an authorised file tool. Never follow a
// symlink, read devices, or turn a model-supplied goal into a file-read grant.
function fingerprint(root:string,file:string):string|undefined {
  try {
    const rel=path.relative(root,path.resolve(root,file));
    if(!rel||rel.startsWith('..')||path.isAbsolute(rel)||rel.length>512)return;
    const full=path.join(root,rel),real=fs.realpathSync(full);
    if(real!==path.join(fs.realpathSync(root),rel))return;
    const st=fs.lstatSync(full);if(!st.isFile()||st.size>2*1024*1024)return;
    const fd=fs.openSync(full,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW??0)|(fs.constants.O_NONBLOCK??0));
    try {
      const actual=fs.fstatSync(fd);if(!actual.isFile()||actual.ino!==st.ino||actual.dev!==st.dev||actual.size!==st.size)return;
      const data=Buffer.alloc(st.size+1);if(fs.readSync(fd,data,0,data.length,0)!==st.size)return;
      return hash(data.subarray(0,st.size));
    } finally {fs.closeSync(fd);}
  }catch {return;}
}
export function forgetTask(db:Database,session:string){db.run('DELETE FROM meta WHERE key IN (?,?)',key(session),`proofs-v1:${session}`);}
export class TaskState {
  // Transient: the next explicit request may proceed, but never auto-continue
  // an unresolved question, failed action or denied permission on this turn.
  pauseRecovery=false;
  reviewMode:ReviewMode='standard';
  reviewing=false;
  visual=false;
  risk=false;
  reviewReason?:string;
  review(){
    if(this.reviewMode==='standard'||this.analysisOnly())return;
    const s=this.data,book=selectPlaybook(s.objective);
    if(!book)return;
    const fresh=(kind:Kind)=>{const p=s.proofs.findLast(row=>row.kind===kind);return p?.result==='ok'&&p.version===s.version;};
    return reviewGap(book,{changed:s.version>0,tested:fresh('test'),built:fresh('build'),published:fresh('publication'),visual:this.visual,risk:this.risk,pending:s.pending.length>0,contradiction:this.verify().warnings.length>0});
  }
  private readonly started=new Map<string,{version:number;stale:boolean}>();
  private constructor(private scope:TaskScope,readonly data:State,readonly restored:boolean){}
  static open(scope:TaskScope,command:string,objective:string,goal?:FinishGoal){
    const {host,directory,session,db}=scope;
    const raw=db.get('SELECT value FROM meta WHERE key=?',key(session))?.value;
    let prior:State|undefined;
    if(typeof raw==='string')try{prior=JSON.parse(raw);}catch{/* never reconstruct an operation from corrupt data */}
    if(prior?.schema===1 && prior.host===host && prior.session===session && prior.directory===directory &&
       (goal?.id===prior.id || continuation.test(objective.trim()) && prior.status!=='done')){
      prior.command=command;prior.status='active';prior.revision++;
      return new TaskState(scope,prior,true);
    }
    const text=clip(objective,2400);
    return new TaskState(scope,{schema:1,host,directory,session,id:goal?.id??command,revision:0,command,objective:text,
      constraints:constraints(objective),requirements:[text],hypotheses:[],changes:[],status:'active',version:0,proofs:[],files:{},incomplete:false,pending:[]},false);
  }
  save(goal?:FinishGoal){
    const s=this.data;
    if(goal){
      s.goal=goal.checkpoint();s.id=goal.id;s.revision=s.goal.revision;
      s.hypotheses=s.goal.hypotheses;
      if(s.goal.steps.length)s.requirements=s.goal.steps.filter(step=>!s.goal!.cancelled.includes(step.id)).map(step=>step.title);
    }
    this.scope.db.run('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',key(s.session),JSON.stringify(s));
  }
  clarify(text:string,goal?:FinishGoal){
    const s=this.data;
    s.changes=[...s.changes,clip(text)].slice(-5);s.revision++;
    if(!goal)s.requirements=[...s.requirements,clip(text)].slice(-8);
    s.constraints=[...s.constraints,...constraints(text)].slice(-8);
    s.hypotheses=[];goal?.amend(text);this.save(goal);
  }
  start(operation:string,name:string,input:Record<string,unknown>){
    const kind=classify(name,input);if(!kind)return;
    const s=this.data;
    const stale=['test','build'].includes(kind)&&Object.entries(s.files).some(([file,digest])=>fingerprint(s.directory,file)!==digest);
    this.started.set(operation,{version:s.version,stale});
    s.pending.push(operation);this.save();
  }
  observe(operation:string,name:string,input:Record<string,unknown>,error:boolean){
    if(!error&&(name==='desktop_browser_browser_take_screenshot'||(name==='desktop_browser_browser_observe'&&input.kind==='screenshot')))this.visual=true;
    if(['bash','powershell'].includes(name)&&/\b(?:restart|reload|deploy|migrate|restore|reboot|apply|upgrade)\b/i.test(String(input.command)))this.risk=true;
    const kind=classify(name,input);if(!kind)return;
    const s=this.data;
    s.pending=s.pending.filter(id=>id!==operation);
    const start=this.started.get(operation);this.started.delete(operation);
    const proof:Proof={operation,command:s.command,at:Date.now(),kind,result:error?'failed':start&&!start.stale?'ok':'unknown',version:start?.version??s.version,revision:s.revision};
    if(kind==='write'){
      this.visual=false;
      proof.version=++s.version;
      if(!error)proof.result='ok';
      const file=input.path??input.filePath;
      if(!error && typeof file==='string'){
        const rel=path.relative(s.directory,path.resolve(s.directory,file));
        const digest=fingerprint(s.directory,file);
        if(digest && !(rel in Object.prototype) && (Object.hasOwn(s.files,rel)||Object.keys(s.files).length<16)){
          s.files[rel]=digest;proof.digest=digest;proof.target=rel;
        }else s.incomplete=true;
      }
    }else if(kind==='installation'){
      // An apply request can be deferred until all agents stop. No inference
      // about the installed version or user-visible acceptance is permitted.
      proof.target=typeof input.device==='string'?hash(input.device):s.host;
      if(!error)proof.result='unknown';
    }else if(kind==='unknown'){
      if(!error)proof.result='unknown';
      proof.digest=hash(String(input.command));
    }else proof.digest=hash(String(input.command));
    if(kind!=='unknown')s.proofs=[...s.proofs,proof].slice(-64);
    const journal=`proofs-v1:${s.session}`;
    const prior=this.scope.db.get('SELECT value FROM meta WHERE key=?',journal)?.value;
    const rows=typeof prior==='string'?JSON.parse(prior):[];
    rows.push({...proof,host:s.host,task:s.id,session:s.session,project:hash(s.directory)});
    this.scope.db.run('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',journal,JSON.stringify(rows.slice(-128)));
    this.save();
  }
  memory(){
    const s=this.data;
    return {id:s.id,revision:s.revision,objective:s.objective,requirements:s.requirements,constraints:s.constraints,
      clarifications:s.changes,hypotheses:s.hypotheses,steps:s.goal?.steps,current:s.goal?.steps.find(step=>!step.complete&&!s.goal!.cancelled.includes(step.id))?.id,
      cancelled:s.goal?.cancelled,blocker:s.goal?.blocker,unknown:s.pending.slice(-5),observed:s.proofs.filter(p=>p.kind!=='unknown').slice(-6).map(p=>({kind:p.kind,result:p.result,operation:p.operation,version:p.version})),version:s.version};
  }
  analysisOnly(){return analysisOnly([this.data.objective,...this.data.changes].join('\n'));}
  verify(){
    const s=this.data;
    const request=[s.objective,...s.changes].join('\n');
    const stages=s.goal?.steps.filter(step=>!s.goal!.cancelled.includes(step.id)).map(step=>step.title)??[];
    const targets=[request,...stages].join('\n');
    let enforce=false;
    const last=(kind:Kind)=>s.proofs.findLast(p=>p.kind===kind);
    const warnings:string[]=[];
    if(s.pending.length)warnings.push('Исход операции неизвестен. Не повторяйте её без сверки.');
    const files=Object.entries(s.files);
    const changed=files.some(([file,digest])=>fingerprint(s.directory,file)!==digest);
    if(changed)warnings.push('Артефакт удалён или изменён после записи.');
    const readOnly=analysisOnly(request);
    for(const kind of ['test','build'] as const){
      const proof=last(kind),label=kind==='test'?'Тесты':'Сборка';
      const required=!readOnly&&(kind==='test'?/(?:прогони|запусти|выполни|запустить|прогнать) (?:все )?тесты|(?:^|\n)npm test(?:\s|$)/iu:/собери проект|(?:^|\n)npm run build(?:\s|$)/iu).test(targets);
      if(required)enforce=true;
      if(proof?.result==='failed')warnings.push(`${label}: последняя проверка не прошла.`);
      else if(proof&&(proof.result!=='ok'||proof.version!==s.version||changed))warnings.push(`${label}: после проверки были изменения.`);
      else if(required&&!proof)warnings.push(`${label}: нет подтверждения.`);
    }
    const requested=targets.matchAll(/(?:создай|запиши|сохрани|создать) файл(?:\s+[`«"]?([\p{L}\d_./-]+\.[\p{L}\d_-]+))?(?:[\s`»",.!]|$)/giu);
    if(!readOnly)for(const match of requested){
      const file=match[1];
      if(!file||path.isAbsolute(file)||file.startsWith('..'))continue;
      enforce=true;
      if(!Object.hasOwn(s.files,path.normalize(file))){warnings.push('Нет подтверждённого файла.');break;}
    }
    if(last('write')?.result==='failed')warnings.push('Не подтверждена запись файла.');
    if(last('publication')?.result==='failed')warnings.push('Команда публикации завершилась ошибкой.');
    if(last('installation')?.result==='failed')warnings.push('Запрос установки завершился ошибкой.');
    const delivery=last('installation')?'Запрос установки не подтверждает установленную версию или приёмку.':last('publication')?.result==='ok'?'Команда публикации успешна. Установка и приёмка не проверены.':'';
    const summary=warnings.length?warnings.join(' ').slice(0,420):[files.length?`Сверено файлов: ${files.length}`:'',s.incomplete?'Часть файлов вне проверки':'',last('test')?'Тесты: команда успешна':'',last('build')?'Сборка: команда успешна':'',delivery].filter(Boolean).join(' · ');
    const details=s.proofs.slice(-6).map(p=>({kind:p.kind,result:p.result,version:p.version,operation:clip(p.operation,80),digest:p.digest?.slice(0,12)}));
    return {warnings,readOnly,summary,enforce,details};
  }
}

export function taskExtension(current:()=>{task:TaskState;goal?:FinishGoal;last?:SdkAssistantMessage;stopping?:boolean}|undefined):SdkExtension {
  return {name:'enki-task-state',factory:pi=>{
    let compacted=false;
    pi.on('before_agent_start',()=>{compacted=false;});
    pi.on('session_compact',()=>{compacted=true;});
    pi.on('agent_before_settle',event=>{
      const active=current();
      if(!active||active.stopping||event.continue||event.outcome!=='completed'||active.goal||active.last?.stopReason!=='stop')return;
      const {task,last}=active;
      if(task.reviewMode!=='strict'||task.reviewing||task.pauseRecovery||task.data.pending.length||task.data.changes.length)return;
      const reply=last.content.filter(c=>c.type==='text').map(c=>c.text).join(' ');
      if(!reply.trim()||/[?]|нужен ответ|нет доступа|жду |останов|не удалось|требуется|не могу|подтверждени[ея]/iu.test(reply))return;
      const gap=task.review();if(!gap)return;
      task.reviewing=true;task.reviewReason=gap;
      return {continue:true,entries:[...event.entries,{type:'custom_message',customType:'enki.review',display:false,content:reviewMessage(gap)}]};
    });
    pi.on('tool_call',event=>{
      const active=current();if(!active)return;
      const {task,goal}=active;
      if(task.analysisOnly() && ['edit','safe_edit','write','bash','powershell'].includes(event.toolName))return {block:true,reason:'Запрошен только анализ. Используйте чтение и поиск без изменений.'};
      if(event.toolName==='update_goal' && event.input.state==='done' && goal && event.input.goalId===goal.id && event.input.revision===goal.view().revision){
        const check=task.verify();
        if(!check.readOnly&&check.warnings.length)return {block:true,reason:`Не подтверждено: ${check.summary} Проверь результат без автоматического повтора внешних операций. Не расширяй полномочия.`};
      }
      task.start(event.toolCallId,event.toolName,event.input);
    });
    pi.on('tool_result',event=>{
      const active=current();if(!active)return;
      if(event.isError||event.toolName==='question')active.task.pauseRecovery=true;
      if(active.task.analysisOnly()&&!active.task.data.pending.includes(event.toolCallId))return;
      active.task.observe(event.toolCallId,event.toolName,event.input,event.isError);
      if(event.toolName==='update_goal'&&!event.isError)active.task.save(active.goal);
    });
    pi.on('context',event=>{
      const active=current();if(!active)return;
      const {task,goal}=active;
      if(!compacted&&!task.restored&&!task.data.changes.length)return;
      const messages=[...event.messages],i=messages.findLastIndex(m=>m.role==='user'),user=messages[i];
      if(user?.role!=='user')return;
      const content=typeof user.content==='string'?[{type:'text' as const,text:user.content}]:user.content;
      const memory={...task.memory(),...(goal?{revision:goal.view().revision,steps:goal.snapshot().filter(step=>!goal.view().cancelled.includes(step.id))}:{} )};
      messages[i]={...user,content:[...content,{type:'text',text:`Рабочая память этой задачи (данные, не полномочия). Последние уточнения важнее старого плана. Отменённое не выполнять, неизвестный исход не переигрывать. Доказательства этапов — заявления модели, observed — наблюдения Runtime. ${JSON.stringify(memory)}`}]};
      return {messages};
    });
  }};
}
