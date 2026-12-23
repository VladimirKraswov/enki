import { afterEach, expect, it } from 'vitest';
import { harness,newSession,type Harness,promptCommand } from '../helpers.ts';
import { localAgentTool } from '../../src/extensions/local-agent.ts';
import { fauxAssistantMessage, fauxToolCall, type FauxResponseStep } from '../../src/sdk/testing.ts';
let h:Harness;
afterEach(async()=>{await h?.stop();});
it('stages the child image identity and carries a bounded MCP selection without modifying the parent',async()=>{
 const staged:Record<string,unknown>[]=[];
 h=await harness({broker:{kind:'supervisor',available:()=>true,async call<T>(method:string,params:Record<string,unknown>){if(method==='image.delegated')staged.push(params);return {} as T;}}});
 const dir=h.project('images'),parent=await newSession(h,dir,{model:h.model('vision')}),tool=localAgentTool(h.runtime,parent);
 h.scripted.setResponses([fauxAssistantMessage('test')]);
 const req={action:'create-session' as const,requestKey:'image-test',prompt:'one image',mcp:['blender']};
 const child=(await tool.execute('create',req)).details;
 expect((await h.waitReceipt(child.commandID!,['completed','failed'])).state).toBe('completed');
 expect(staged).toEqual([{sessionID:child.sessionID,directory:dir,messageID:child.commandID,vision:true}]);
 expect(h.runtime.db.get('SELECT value FROM meta WHERE key=?','mcp-request:'+child.sessionID)?.value).toBe('["blender"]');
 expect(h.runtime.db.get('SELECT value FROM meta WHERE key=?','mcp-request:'+parent)).toBeFalsy();
 await expect(tool.execute('changed',{...req,mcp:['other']})).rejects.toThrow('другому');
 expect(staged).toHaveLength(1);
});
it('starts a visible local Pi chat once, reads its own final answer, never later manual work',async()=>{
 h=await harness();const dir=h.project('delegate'), parent=await newSession(h,dir,{model:h.model()}), tool=localAgentTool(h.runtime,parent);
 h.scripted.setResponses([fauxAssistantMessage('fixture result'),fauxAssistantMessage('unrelated later answer')]);
 const req={action:'create-session' as const,requestKey:'review',prompt:'check fixture',title:'Review'};
 const r=(await tool.execute('first',req)).details;
 expect(r.sessionID).not.toBe(parent);expect(r.directory).toBe(dir);expect(r.commandID).toBeTruthy();
 expect(h.runtime.catalog.recent({archived:false,directory:dir}).records.map(x=>x.id)).toContain(r.sessionID);
 expect((await h.waitReceipt(r.commandID!,['failed','completed'])).state).toBe('completed');
 expect((await tool.execute('repeat',req)).details.sessionID).toBe(r.sessionID);
 const status={action:'status' as const,requestKey:'review'};
 expect((await tool.execute('read',status)).details).toMatchObject({state:'completed',result:'fixture result'});
 await h.command(promptCommand(h,'later',r.sessionID,dir,'separate question'));await h.waitReceipt('later',['completed']);
 expect((await tool.execute('read2',status)).details.result).toBe('fixture result');
 await expect(tool.execute('conflict',{...req,prompt:'different'})).rejects.toThrow('другому');
 await expect(localAgentTool(h.runtime,r.sessionID).execute('nested',req)).rejects.toThrow('дальше');
 const other=await newSession(h,dir);await expect(localAgentTool(h.runtime,other).execute('other',status)).rejects.toThrow('нет поручения');
 expect(h.scripted.calls()).toBe(2);
});
it('exposes local delegation to a running parent Pi session and returns a ticket before child completion',async()=>{
 h=await harness(); const dir=h.project('running-parent'), parent=await newSession(h,dir,{permission:[{permission:'local_agent',pattern:'*',action:'allow'}]});
 let release!:()=>void; const held=new Promise<void>(ok=>{release=ok;});
 let childId='', ticket='';
 const answer: FauxResponseStep = async ctx => {
   const result = ctx.messages.find(m=>'toolCallId' in m && m.toolCallId==='delegate');
   if (result && 'content' in result && Array.isArray(result.content) && result.content[0]?.type==='text') {
     const r=JSON.parse(result.content[0].text); childId=r.sessionID; ticket=r.commandID; return fauxAssistantMessage('Родитель продолжил.');
   }
   await held; return fauxAssistantMessage('Дочерняя работа готова.');
 };
 h.scripted.setResponses([async ctx=>{expect(ctx.tools.some(t=>t.name==='local_agent')).toBe(true);return fauxAssistantMessage([fauxToolCall('local_agent',{action:'create-session',requestKey:'piece',prompt:'Independent fixture task'},{id:'delegate'})],{stopReason:'toolUse'});},answer,answer]);
 try { await h.command(promptCommand(h,'parent-local',parent,dir,'Делегируй часть')); await h.waitReceipt('parent-local',['completed']); expect(childId).not.toBe(parent);expect(ticket).toBeTruthy();expect(h.runtime.ledger.get(ticket)?.state).not.toBe('completed'); }
 finally {release();}
 expect((await h.waitReceipt(ticket,['failed','completed'])).state).toBe('completed');
});

it('does not invoke inference for empty local chats, rejects project paths',async()=>{
 h=await harness();const dir=h.project('empty'), parent=await newSession(h,dir), tool=localAgentTool(h.runtime,parent);
 const r=await tool.execute('empty',{action:'create-session',requestKey:'empty',title:'Без задачи'});
 expect(r.details).toMatchObject({state:'created',commandID:null,directory:dir});
 await expect(tool.execute('bad',{action:'create-project',requestKey:'bad',projectName:'../outside'})).rejects.toThrow('без пути');
 expect(h.scripted.calls()).toBe(0);
});
