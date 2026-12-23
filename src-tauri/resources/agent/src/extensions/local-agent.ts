import { createHash } from 'node:crypto';
import fs from 'node:fs';
import {enqueueLocal,ticket,verifyLocal} from './local-handoff.ts';
import { Type, type Static } from 'typebox';
import type { Runtime } from '../core/runtime.ts';
import type { SdkExtension } from '../sdk/adapter.ts';
import { newRemoteProject } from '../remote/project.ts';
import { isReadOnlyOrigin } from '../protocol.ts';

const params = Type.Object({
  action: Type.Union([Type.Literal('create-session'), Type.Literal('create-project'), Type.Literal('prompt'), Type.Literal('status')]),
  requestKey: Type.String({ minLength: 1, maxLength: 80, description: 'Stable task key scoped to your chat; reuse for status. Different independent tasks need different keys.' }),
  title: Type.Optional(Type.String({ maxLength: 120 })),
  sessionID: Type.Optional(Type.String({maxLength:160,description:'Exact existing local chat ID for prompt only. Otherwise use its unique title.'})),
  mcp: Type.Optional(Type.Array(Type.String({pattern:'^[a-z0-9][a-z0-9-]{0,31}$'}),{maxItems:8,description:'For new chats: requested enabled on-demand Enki MCP ids (e.g. blender). Verify tools in the child; never import external configs.'})),
  projectName: Type.Optional(Type.String({ maxLength: 120, description: 'Only for explicitly requested NEW local project. Never a path.' })),
  prompt: Type.Optional(Type.String({ maxLength: 16000, description: 'Self-contained assigned task and acceptance criteria. Omit to create an empty chat.' })),
}, {additionalProperties:false});
type Host = Pick<Runtime,'db'|'catalog'|'registry'|'dispatcher'|'ledger'|'hub'|'queue'|'config'>;
type LocalResult = {
  content: {type:'text';text:string}[];
  details: {sessionID:string;commandID:string|null;state:string;directory?:string|null;title?:string|null;
    result?:string;error?:string|null;position?:number|null;entryID?:string|null;note?:string};
};
type Link = { child:string; digest:string; command:string|null; item?:string };
const hash = (s:string) => createHash('sha256').update(s).digest('hex');
export function localAgentTool(host:Host, owner:string) {
  return {name:'local_agent', label:'Локальные сессии Enki', parameters:params,
    description:'For an explicit handoff to an EXISTING chat on this computer use action=prompt with sessionID or unique title, prompt and stable requestKey. Sends visible normal input, queues if busy. Check status with the same requestKey before reporting; queued is NOT running. Never use Hub or create a replacement. Create a separate visible chat/parallel worker ON THIS ENKI when the user requests delegation, without Hub exchange. create-session uses the current project; create-project only for an explicitly requested new project. Pass prompt to start work, not to copy chat history. For several independent tasks use distinct keys, assign disjoint files/work to avoid conflicts. status reads the original receipt. Do not poll in a shell loop. Use hub_exchange instead ONLY for another explicitly requested device. No fallback between routes.',
    async execute(_call:string, input:Static<typeof params>, signal?:AbortSignal):Promise<LocalResult> {
      signal?.throwIfAborted(); const parent = host.catalog.get(owner);
      if (!parent || parent.archived || isReadOnlyOrigin(parent.origin)) throw Error('Исходный чат недоступен для записи.');
      const isChild = host.db.get('SELECT 1 FROM meta WHERE key=?', `local-agent-child:${owner}`);
      if (isChild || parent.parentId) throw Error('Дочерний агент не может делегировать работу дальше.');
      const key = input.requestKey.trim(); if (!key) throw Error('Нужен стабильный ключ поручения.');
      const prefix = `local-agent:${owner}:`, lookup = prefix+hash(key);
      const saved = host.db.get('SELECT value FROM meta WHERE key=?',lookup)?.value;
      let link:Link|undefined = typeof saved==='string' ? JSON.parse(saved) : undefined;
      const project = input.projectName?.trim() || '', title = input.title?.trim() || '', prompt = input.prompt?.trim() ? input.prompt : '';
      const id=input.sessionID?.trim()||'';
      if (id&&input.action!=='prompt') throw Error('ID существующего чата допустим только для prompt.');
      if (input.action === 'status') {
        if (!link) throw Error('У этого чата нет поручения с таким ключом.');
      } else {
        if ((input.action==='create-project') !== !!project) throw Error('Имя нового проекта требуется только для create-project.');
        const requested=[...new Set(input.mcp??[])].sort();
        if(requested.length&&input.action==='prompt')throw Error('В существующем чате используйте connect_mcp.');
        const digest = hash(JSON.stringify([input.action,title,project,prompt,...(input.action==='prompt'?[id]:[]),...requested]));
        if (link && link.digest !== digest) throw Error('Ключ уже относится к другому поручению. Проверьте status; ничего не запущено.');
        if (!link) {
          const model = parent.model;
          if (input.action!=='prompt' && prompt && !model) throw Error('Модель исходного чата не подтверждена. Ничего не запущено.');
          const existing = host.db.all('SELECT value FROM meta WHERE key GLOB ?', prefix+'*');
          if (existing.length >= 128) throw Error('Лимит отдельных поручений исходного чата (128).');
          if (prompt && existing.filter(row => {
            const ref=JSON.parse(String(row.value)) as Link;
            const state=ref.item?ticket(host,ref.child,ref.item).state:ref.command&&host.ledger.get(ref.command)?.state;
            return state&&['queued','accepted','dispatching','running'].includes(state);
          }).length >= 4) throw Error('Уже выполняются четыре локальных поручения. Проверьте их status.');
          if(input.action==='prompt') {
            const sent=enqueueLocal(host,owner,lookup,digest,title,id,prompt);
            return verifyLocal(host,sent.child,sent.item,signal);
          }
          const directory = project ? newRemoteProject(project) : parent.directory;
          try {
            link = host.db.transaction(() => {
              const child = host.registry.create({directory, title:title || 'Отдельная задача', model, permission:parent.permission});
              if(requested.length)host.db.run('INSERT INTO meta(key,value) VALUES(?,?)',`mcp-request:${child.id}`,JSON.stringify(requested));
              const value:Link = {child:child.id,digest,command:prompt ? `local-agent-${child.id}` : null};
              host.db.run('INSERT INTO meta(key,value) VALUES(?,?),(?,?)',lookup,JSON.stringify(value),`local-agent-child:${child.id}`,owner);
              return value;
            });
          } catch (error) { if (project) {try {fs.rmdirSync(directory);} catch { /* never remove a nonempty project */ }} throw error; }
          // Crash between registration and dispatch: status reports unconfirmed, never replays.
          if (link.command && model) host.dispatcher.submit({id:link.command,kind:'prompt',sessionID:link.child,directory,payload:{parts:[{type:'text',text:prompt}],model,...(host.hub.route(model.providerID,model.modelID)?{hubRoute:true}:{})}});
        }
      }
      if(link.item)return verifyLocal(host,link.child,link.item,signal);
      const child = host.catalog.get(link.child), receipt = link.command ? host.ledger.get(link.command) : null;
      let result: string | undefined;
      if (input.action === 'status' && child && !child.archived && receipt?.state === 'completed' && receipt.entryId) {
        // Never disclose later/manual work in a visible child chat. If the
        // owning user entry is outside the bounded page, return receipt only.
        const page = host.registry.historyPage(child, 64).messages;
        const at = page.findIndex(m => m.info.role === 'user' && m.info.id === receipt.entryId);
        if (at >= 0) {
          for (const m of page.slice(at + 1)) {
            if (m.info.role === 'user') break;
            if (m.info.role === 'assistant' && m.info.finish === 'stop' && !m.info.summary) {
              const output = m.parts.filter(p => p.type === 'text' && !p.synthetic).map(p => p.text || '').join('\n');
              if (output) result = output.slice(0,4000);
            }
          }
        }
      }
      const details = {sessionID:link.child, directory:child?.directory ?? null, title:child?.title ?? null, commandID:link.command,
        state:receipt?.state ?? (link.command?'unconfirmed':'created'), error:receipt?.error ?? null, ...(result ? {result} : {})};
      return {content:[{type:'text' as const,text:JSON.stringify(details)}],details};
    }};
}
export function localAgentExtension(host:Host, owner:string):SdkExtension {
  return {name:'enki-local-agent',factory:pi=>{pi.registerTool(localAgentTool(host,owner));}};
}
