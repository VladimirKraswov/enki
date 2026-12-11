import { expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { validatePiBytes } from '../src/legacy/pi-jsonl.ts';
import { snapshotSessions, snapshotSessionsForUpdate, verifySessionSnapshot } from '../src/platform/update-snapshot.ts';

const timestamp='2026-01-01T00:00:00Z';
const header={type:'session',version:3,id:'fixture',cwd:'/fixture',timestamp};
const jsonl=(entries:unknown[])=>Buffer.from(entries.map(e=>JSON.stringify(e)).join('\n'));
it('keeps UTF-8 error precedence, physical line numbers and first-line BOM semantics',()=>{
  expect(validatePiBytes(Buffer.from('\ufeff'+JSON.stringify(header))).sessionId).toBe('fixture');
  expect(()=>validatePiBytes(Buffer.from(JSON.stringify(header)+'\n\n\ufeff{}'))).toThrow(/malformed_json, строка 3/);
  expect(()=>validatePiBytes(Buffer.concat([Buffer.from('bad\n'),Buffer.from([0xc0])]))).toThrow(/invalid_utf8, строка 1/);
});
it('does not match an assistant tool call on a sibling branch or one with another name',()=>{
  const call={type:'message',id:'a',parentId:null,timestamp,message:{role:'assistant',timestamp:1,api:'x',provider:'x',model:'x',stopReason:'toolUse',usage:{input:1,output:1,cacheRead:0,cacheWrite:0,totalTokens:2,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},content:[{type:'toolCall',id:'c',name:'test',arguments:{}}]}};
  const other={type:'session_info',id:'b',parentId:null,timestamp};
  const result={type:'message',id:'r',parentId:'a',timestamp,message:{role:'toolResult',timestamp:3,toolCallId:'c',toolName:'test',content:[],isError:false}};
  expect(validatePiBytes(jsonl([header,call,other,result])).leafId).toBe('r');
  for(const bad of [{...result,parentId:'b'},{...result,message:{...result.message,toolName:'other'}}]) expect(()=>validatePiBytes(jsonl([header,call,other,bad]))).toThrow(/tool_result_not_on_branch, строка 4/);
});
it('copies a standalone runtime snapshot off the main thread with the original receipt format',async()=>{
  const root=mkdtempSync(path.join(tmpdir(),'enki-io-'));const [a,b]=[randomUUID(),randomUUID()];let ticks=0;const timer=setInterval(()=>ticks++,1);
  try{for(const id of [a,b])mkdirSync(path.join(root,'update-backups',id),{recursive:true});const dir=path.join(root,'sessions','abcdef1234567890');mkdirSync(dir,{recursive:true});writeFileSync(path.join(dir,'test.jsonl'),jsonl([header]));const expected=snapshotSessions(root,a);const got=await snapshotSessionsForUpdate(root,b);expect(got).toEqual(expected);expect(ticks).toBeGreaterThan(0);expect(verifySessionSnapshot(root,b,got)).toHaveLength(1);}finally{clearInterval(timer);rmSync(root,{recursive:true,force:true});}
});
