import {createHash} from 'node:crypto';
import type {SdkMessage} from '../sdk/adapter.ts';

const digest=(s:string)=>createHash('sha256').update(s).digest('hex');
const reads=new Set(['read','repo_inspect','lsp_diagnostics','lsp_definition','lsp_hover']);
const reports=new Set(['get_goal','update_goal']);
function key(tool:string,args:Record<string,unknown>){
  return JSON.stringify([tool,Object.keys(args).sort().map(k=>[k,args[k]])]);
}
/** Project old, successful text observations only. Keep every envelope and
 * toolCallId, all user messages, images, errors and the latest tool batch. */
export function projectContext(messages:SdkMessage[]):SdkMessage[]{
  if(messages.length<5)return messages;
  // The 192K synthetic pair lost a fact with aggressive projection. Fall
  // back to unmodified SDK input for large histories and comparison tasks.
  // Character cap is a conservative independent bound, not a token estimate.
  let chars=0;
  for(const m of messages){
    if(m.role==='assistant' && (m.usage?.totalTokens??0)>=150000)return messages;
    if(m.role!=='user'&&m.role!=='assistant'&&m.role!=='toolResult')continue;
    if(typeof m.content==='string')chars+=m.content.length;
    else for(const part of m.content)if(part.type==='text')chars+=part.text.length;
    if(chars>=320000)return messages;
  }
  const user=messages.findLast(m=>m.role==='user');
  if(user?.role==='user'){
    const intent=typeof user.content==='string'?user.content:user.content.map(p=>p.type==='text'?p.text:'').join(' ');
    if(/сравни|сопостав|до и после|предыдущ[а-яё]+ верси|compare|\bdiff\b/iu.test(intent))return messages;
  }
  const calls=new Map<string,{name:string;args:Record<string,unknown>;index:number}>();
  const ambiguous=new Set<string>();
  let batch=-1;
  for(const [index,m] of messages.entries()){
    if(m.role!=='assistant')continue;
    for(const c of m.content)if(c.type==='toolCall'){
      batch=index;
      if(calls.has(c.id))ambiguous.add(c.id);
      calls.set(c.id,{name:c.name,args:c.arguments,index});
    }
  }
  let out=messages;
  const newer=new Map<string,{hash:string;id:string;partial:boolean}>();
  const plans=new Map<string,number>();
  for(let i=messages.length-1;i>=0;i--){
    const m=messages[i];
    if(m.role!=='toolResult'||m.isError||ambiguous.has(m.toolCallId)||m.content.length!==1||m.content[0].type!=='text')continue;
    const call=calls.get(m.toolCallId);
    if(!call||call.index>=i||call.name!==m.toolName||!call.args||typeof m.toolCallId!=='string')continue;
    const text=m.content[0].text;
    let summary='';
    if(reports.has(call.name)&&text.length<64000){
      try{
        const plan=JSON.parse(text);
        if(typeof plan.goalId!=='string'||!Number.isSafeInteger(plan.revision)||!Array.isArray(plan.steps)||plan.steps.length>8||plan.wait||plan.blocker||plan.hub?.length)continue;
        const revision=plans.get(plan.goalId);
        if(revision!==undefined&&revision>plan.revision){
          const done=plan.steps.filter((s:{complete:boolean})=>s.complete).map((s:{id:string;evidence:string})=>[s.id,String(s.evidence).slice(0,220)]);
          summary=`Предыдущий план r${plan.revision}, актуален r${revision}. Заявленные итоги: ${JSON.stringify(done)}`;
        }
        plans.set(plan.goalId,Math.max(revision??0,plan.revision));
      }catch{continue;}
    }else if(reads.has(call.name)||call.name==='bash'||call.name==='powershell'){
      if(text.length>1024*1024)continue;
      const k=key(call.name,call.args),hash=digest(text),recent=newer.get(k);
      const partial=/truncated|use offset|показаны строки|showing lines|bytes limit/i.test(text);
      if(!recent||recent.hash!==hash)newer.set(k,{hash,id:m.toolCallId,partial});
      if(!recent)continue;
      const same=recent.hash===hash;
      // Never infer equivalence from a command name. Only an exact duplicate
      // result, or the same slice of a file that was successfully re-read.
      if(!same && !(call.name==='read' && typeof call.args.path==='string' && !('offset' in call.args)&&!('limit' in call.args) && !/truncated|use offset|показаны строки/i.test(text)))continue;
      if(!same && (partial||recent.partial||/error|failed|exception|ошибк/iu.test(text)))continue;
      summary=`[${same?'Повтор':'Прежнее чтение'} ${call.name}, ${text.length} знаков, sha256:${hash.slice(0,12)}. См. более поздний результат ${recent.id.slice(0,96)}. Оригинал сохранён.]`;
    }
    if(!summary||summary.length+256>=text.length||call.index===batch)continue;
    if(out===messages)out=messages.slice();
    out[i]={...m,content:[{type:'text',text:summary}]};
  }
  return out;
}

// One run only. Do not collapse two different diagnostics just because they
// came from the same command. Polls, permissions and mutations are not probes.
export class ProbeProgress {
  private observations=new Map<string,number>();
  private redundant=0;
  private stalled=false;
  private warned=false;
  reset(){this.repeated.clear();this.observations.clear();this.redundant=0;this.stalled=false;this.warned=false;}
  observe(tool:string,input:Record<string,unknown>,result:string,error:boolean){
    if(!error&&['write','edit','safe_edit'].includes(tool)){this.reset();return;}
    if(!reads.has(tool)&&!['bash','powershell','edit','write','safe_edit'].includes(tool))return;
    if(!error&&!reads.has(tool)){
      // Successful shell probes may be status polls: don't block or count
      // them. A new outcome, however, breaks an earlier failure streak.
      this.repeated.clear();this.redundant=0;this.warned=false;this.stalled=false;return;
    }
    if(error && /denied|permission|cancelled|aborted|отмен|запрещ|отказано|timeout|таймаут/iu.test(result))return;
    const fingerprint=digest(JSON.stringify([tool,error,error?null:key(tool,input),result]));
    const count=(this.observations.get(fingerprint)??0)+1;
    if(this.observations.size>=128&&!this.observations.has(fingerprint))this.observations.delete(this.observations.keys().next().value!);
    this.observations.set(fingerprint,count);
    if(count===1){this.repeated.clear();this.redundant=0;this.warned=false;this.stalled=false;return;}
    this.note(tool,input);
    this.redundant++;
    if(this.redundant>=5)this.stalled=true;
    if(this.redundant>=2&&!this.warned){this.warned=true;return 'Повтор без новых данных. Смени гипотезу или источник проверки. Не повторяй внешнюю операцию.';}
  }
  block(tool:string,input:Record<string,unknown>){
    if(!this.stalled)return false;
    if(!reads.has(tool)&&!['bash','powershell','edit','write','safe_edit'].includes(tool))return false;
    return this.repeated.has(digest(key(tool,input)));
  }
  private repeated=new Set<string>();
  private note(tool:string,input:Record<string,unknown>){if(this.repeated.size<128)this.repeated.add(digest(key(tool,input)));}
}
