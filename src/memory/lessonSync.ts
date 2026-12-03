import {config} from '../hub/client';
import {store} from '../state/store';
import {digest,hubIdentity,memoryPage,memoryWrite} from './client';
import {projects,projectKey,uuid,type ProjectScope} from './projects';
import {lessonFromOutcome} from '../../src-tauri/resources/agent/src/skills/standard-lessons';

// The only text eligible for automatic export is a literal shipped with Enki.
const standard=new Set(['no_answer','length','terminated','error'].map(reason=>lessonFromOutcome({state:'failed',reason})));
const prefix='enki.learning.standard.v1:';
const key=(scope:ProjectScope,project:string)=>prefix+JSON.stringify([projectKey(scope),project]);
export function standardSince(scope:ProjectScope,project:string){const value=Number(localStorage.getItem(key(scope,project)));return Number.isSafeInteger(value)&&value>0?value:0;}
export function setStandardSharing(scope:ProjectScope,project:string,on:boolean){if(on)localStorage.setItem(key(scope,project),String(Date.now()));else localStorage.removeItem(key(scope,project));}
export function transferableLesson(l:{id:string;text:string;created:number},since:number){return since>0&&uuid(l.id)&&Number.isSafeInteger(l.created)&&l.created>since&&standard.has(l.text);}
export async function syncStandardLessons(){
  let enabled=false;for(let i=0;i<localStorage.length;i++){if(localStorage.key(i)?.startsWith(prefix)){enabled=true;break;}}if(!enabled)return;
  const state=store.getSnapshot(),backend=store.maybeBackend(),directory=state.directory,server=state.prefs.workspaceKey??state.prefs.endpoint;
  if(!backend||!directory)return;
  const current=()=>{const s=store.getSnapshot();return store.maybeBackend()===backend&&s.directory===directory&&(s.prefs.workspaceKey??s.prefs.endpoint)===server;};
  const c=await config();if(!c.enabled||!c.shareText)return;
  const scope={hub:await hubIdentity(c),server,directory},b=await projects.get(scope);if(!b)return;
  const since=standardSince(scope,b.projectID);if(!since||!current())return;
  const rows=await backend.client.request<{id:string;text:string;created:number}[]>('GET','/learning/lessons',{query:{directory}});
  const eligible=rows.filter(l=>transferableLesson(l,since));if(!eligible.length)return;
  const page=await memoryPage(scope,b.projectID);
  for(const l of eligible){const anchor=await digest(`lesson:${l.id}`);if(page.entries.some(e=>e.id===l.id||e.source.anchor===anchor))continue;
    const entry={id:l.id,project:b.projectID,kind:'runbook',title:l.text.slice(0,100),text:l.text,source:{anchor,revision:1,digest:await digest(l.text),engine:'pi',accepted:true},expiresAt:Date.now()+90*86400000};
    if((await projects.get(scope))?.projectID!==b.projectID||!current()||standardSince(scope,b.projectID)!==since)return;
    await memoryWrite(scope,{action:'save',expected:null,entry});
  }
}
