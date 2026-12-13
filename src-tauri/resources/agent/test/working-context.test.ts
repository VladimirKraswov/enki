import {it,expect} from 'vitest';
import {ProbeProgress,projectContext} from '../src/policy/working-context.ts';
import {checkOutput} from '../src/policy/tool-output.ts';
import {formatDiagnostics} from '../src/extensions/lsp.ts';
import {fauxToolCall,fauxAssistantMessage} from '../src/sdk/testing.ts';
import type {SeedMessage} from '../src/sdk/adapter.ts';

function pair(id:string,tool:string,text:string,error=false,args:Record<string,string>={path:'a.ts'}):SeedMessage[]{
  return [fauxAssistantMessage([fauxToolCall(tool,args,{id})],{stopReason:'toolUse'}),{role:'toolResult',toolName:tool,toolCallId:id,content:[{type:'text',text}],isError:error,timestamp:1}];
}
const user:SeedMessage={role:'user',content:'Сохрани ограничения',timestamp:1};
it('keeps errors, different ranges, incomplete reads, duplicate IDs and images intact',()=>{
  const long='z'.repeat(8000);
  for(const prefix of [pair('a','read',long,true),pair('a','read',long+' truncated'),pair('a','read',long,false,{path:'b.ts'}),pair('b','read',long),pair('a','bash',long)]){
    const original=[user,...prefix,...pair('b','read','new')];expect(projectContext(original)).toBe(original);
  }
  const original=[user,...pair('a','read',long),...pair('b','read','new')];
  const first=original[2];if(first.role==='toolResult')first.content.push({type:'image',mimeType:'image/png',data:'fake'});
  expect(projectContext(original)).toBe(original);
});
it('does not replace observations when the user asks to compare versions',()=>{
  const rows:SeedMessage[]=[...pair('first','read','x'.repeat(5000)),...pair('last','read','y'),{role:'user',content:'Сравни обе версии',timestamp:100}];
  expect(projectContext(rows)).toBe(rows);
});
it('compresses only superseded reports of one goal and keeps evidence and the most recent report',()=>{
  const report=(revision:number)=>JSON.stringify({goalId:'g',revision,steps:[{id:'G1',title:'test',complete:true,evidence:'proof'},{id:'G2',title:'x'.repeat(300),evidence:'y'.repeat(160),complete:false}]});
  const rows=[user,...pair('a','get_goal',report(1)),...pair('b','get_goal',report(2))];
  const out=projectContext(rows);expect(JSON.stringify(out[2])).toContain('proof');expect(JSON.stringify(out[2])).not.toContain('y'.repeat(160));expect(out.at(-1)).toBe(rows.at(-1));
});
it('warns on alternating familiar observations, then refuses repeats but not new probes, approvals, or a changed file',()=>{
  const guard=new ProbeProgress(),a={path:'a'},b={path:'b'};
  const observations=[a,b,a,b,a,b,a].map(p=>guard.observe('read',p,p.path,false));
  expect(observations.filter(Boolean)).toHaveLength(1);expect(guard.block('read',a)).toBe(true);
  expect(guard.block('question',a)).toBe(false);expect(guard.block('read',{path:'new'})).toBe(false);
  guard.observe('read',b,'changed',false);expect(guard.block('read',a)).toBe(false);
  for(let i=0;i<8;i++)guard.observe('bash',{command:'npm test'},'error TS1234',true);
  expect(guard.block('bash',{command:'npm test'})).toBe(true);
  guard.observe('edit',a,'updated',false);expect(guard.block('bash',{command:'npm test'})).toBe(false);
  for(let i=0;i<9;i++)guard.observe('bash',{command:'status'},'pending',false);
  expect(guard.block('bash',{command:'status'})).toBe(false);
});
it('prioritizes a late LSP error without mutating the server result and marks omissions',()=>{
  const warnings=Array.from({length:150},(_,i)=>({severity:2,message:`warning ${i}`}));
  const rows=[...warnings,{severity:1,message:'real error',code:103}];
  const text=formatDiagnostics('f.ts',rows);expect(text.split('\n')[1]).toContain('[103]: real error');expect(text).toContain('Пропущено: 51');expect(rows[0].severity).toBe(2);
});
it('does not fabricate command exit or a complete journal',()=>{
  expect(checkOutput('npm test',{output:'ok'})).toBeUndefined();
  expect(checkOutput('npm test | tail',{exit_code:0,truncated:false,output:'ok'})).toBeUndefined();
  expect(JSON.parse(checkOutput('cargo build',{exit_code:101,truncated:true,output:'error: bad'})!.split('\n')[0])).toMatchObject({check:'build',exit:101,log:null,partial:true});
});
