import fs from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { harness, newSession, promptCommand, tempDir } from '../helpers.ts';
import { fauxAssistantMessage, fauxToolCall } from '../../src/sdk/testing.ts';
import { records, rotateTranscript, ROTATE_BYTES, RESET_NOTICE } from '../../src/sessions/transcript-archive.ts';
import { validateTranscript } from '../../src/sdk/adapter.ts';

const terminal = ['completed', 'failed', 'rejected', 'cancelled'];
const timestamp = new Date().toISOString();
function grow(file: string, generation: number) {
  const last = JSON.parse(records(file, true).next().value!.line);
  let parentId = last.type === 'session' ? null : last.id;
  const content = 'private-old'.repeat(24000);
  const fd = fs.openSync(file, 'a');
  try {
    for (let i = 0; i < 260; i++) {
      const id = `old-${generation}-${i}`;
      fs.writeFileSync(fd, JSON.stringify({ type: 'message', id, parentId, timestamp,
        message: { role: 'user', timestamp: 1, content } }) + '\n');
      parentId = id;
    }
  } finally { fs.closeSync(fd); }
  expect(fs.statSync(file).size).toBeGreaterThan(ROTATE_BYTES);
}

it('recovers a large screenshot tail without reset, dropping only inspection pixels and retaining the byte-exact original',async()=>{
 const h=await harness();try{
 const directory=h.project('large-images'),id=await newSession(h,directory),dir=h.runtime.sessionDir(directory);
 fs.mkdirSync(dir,{recursive:true});const file=path.join(dir,'images.jsonl');
 fs.writeFileSync(file,JSON.stringify({type:'session',version:3,id,cwd:directory,timestamp})+'\n');
 let parentId:string|null=null;
 const add=(key:string,entry:object)=>{fs.appendFileSync(file,JSON.stringify({id:key,parentId,timestamp,...entry})+'\n');parentId=key;};
 const image=(data:string)=>({type:'image',data,mimeType:'image/png'});
 add('user',{type:'message',message:{role:'user',content:[image('KEEP_USER')],timestamp:1}});
 add('summary',{type:'compaction',summary:'KEEP_SUMMARY',firstKeptEntryId:'user',tokensBefore:12});
 for(let i=0;i<9;i++)add('frame'+i,{type:'message',message:{role:'toolResult',toolName:i?'read':'desktop_browser_browser_take_screenshot',toolCallId:'call'+i,content:[image('A'.repeat(8*1024*1024)),{type:'text',text:'KEEP_TEXT'}],timestamp:2,isError:false}});
 for(const name of ['question','mesh_codemode_code_execute'])add(name,{type:'message',message:{role:'toolResult',toolName:name,toolCallId:name,content:[image('KEEP_'+name)],timestamp:3,isError:false}});
 const size=fs.statSync(file).size;rotateTranscript(file,id,validateTranscript);
 const raw=fs.readFileSync(file,'utf8');expect(raw.length).toBeLessThan(10000);
 for(const token of ['KEEP_USER','KEEP_SUMMARY','KEEP_question','KEEP_mesh_codemode_code_execute'])expect(raw).toContain(token);
 expect(raw.match(/KEEP_TEXT/g)).toHaveLength(9);expect(raw).not.toContain(RESET_NOTICE);
 expect(fs.statSync(path.join(dir,JSON.parse(raw.split('\n')[0]).enkiArchive.name)).size).toBe(size);
 }finally{await h.stop();}
});

it('recovers without inference from no cut and then a long suffix, across two restarts and archives', async () => {
  const data = tempDir('reset');
  let h = await harness({ data });
  const directory = h.project('big'), sessionID = await newSession(h, directory, { permission: [{ permission: '*', pattern: '*', action: 'allow' }] });
  const dir = h.runtime.sessionDir(directory), file = path.join(dir, 'big.jsonl');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ type: 'session', version: 3, id: sessionID, cwd: directory, timestamp }) + '\n');
  h.runtime.catalog.update(sessionID, { sessionFile: file });
  fs.appendFileSync(file, JSON.stringify({ type: 'message', id: 'policy', parentId: null, timestamp,
    message: { role: 'system', timestamp: 1, content: 'fixture', toolsRemoved: [{ name: 'write' }] } }) + '\n');
  const markers: string[] = [];
  try {
    for (let n = 0; n < 2; n++) {
      grow(file, n);
      expect(() => rotateTranscript(file, sessionID, validateTranscript)).toThrow(/Сбросить контекст/);
      const request = { id: `recover-${n}`, kind: 'context.reset', directory, sessionID, payload: { confirmed: true } } as const;
      await h.command(request);
      expect(await h.waitReceipt(request.id, terminal)).toMatchObject({ state: 'completed' });
      await h.command(request);
      expect(h.scripted.calls()).toBe(0);
      const marker = JSON.parse(records(file, true).next().value!.line);
      expect(marker).toMatchObject({ type: 'compaction', firstKeptEntryId: marker.id, details: { context_reset: true } });
      markers.push(marker.id);
      await h.stop();
      h = await harness({ data });
    }
    expect(fs.readdirSync(dir).filter(f => f.endsWith('.archive'))).toHaveLength(2);
    const rec = h.runtime.catalog.get(sessionID)!;
    const previous = (before: string) => h.runtime.registry.historyPage(rec, 1, before).messages[0]?.info.id;
    expect(previous(markers[1])).toBe('old-1-259');
    expect(previous('old-1-0')).toBe(markers[0]);
    expect(previous(markers[0])).toBe('old-0-259');
    await h.command({ id: 'cold-reset', kind: 'context.reset', directory, sessionID, payload: { confirmed: true } });
    expect(await h.waitReceipt('cold-reset', terminal)).toMatchObject({ state: 'completed' });
    expect(h.runtime.registry.live(sessionID)).toBeUndefined();
    expect(h.scripted.calls()).toBe(0);
    fs.writeFileSync(path.join(directory, 'probe.txt'), 'read-file-ok');
    h.scripted.setResponses([async ({ messages, tools }) => {
      expect(tools?.map(t => t.name)).not.toContain('write');
      expect(JSON.stringify(messages)).not.toContain('private-old');
      return fauxAssistantMessage([fauxToolCall('bash', { command: 'echo shell-ok' }),
        fauxToolCall('read', { path: 'probe.txt' })], { stopReason: 'toolUse' });
    }, async ({ messages }) => {
      const results = JSON.stringify(messages.filter(m => m.role === 'toolResult'));
      expect(results).toContain('shell-ok');
      expect(results).toContain('read-file-ok');
      return fauxAssistantMessage('ok');
    }]);
    await h.command(promptCommand(h, 'resume', sessionID, directory, 'hello'));
    expect(await h.waitReceipt('resume', terminal)).toMatchObject({ state: 'completed' });
    await h.command({ id: 'live-reset', kind: 'context.reset', directory, sessionID, payload: { confirmed: true } });
    expect(await h.waitReceipt('live-reset', terminal)).toMatchObject({ state: 'completed' });
    expect(h.scripted.calls()).toBe(2);
    const latest = JSON.parse(records(file, true).next().value!.line);
    expect(latest.firstKeptEntryId).toBe(latest.id);
    expect(previous(markers[0])).toBe('old-0-259');
  } finally { await h.stop(); }
}, 30000);

it('never treats broken references or an unmarked empty string as a reset, even with consent', () => {
  const dir = path.join(tempDir('broken'), 'a'.repeat(16));
  fs.mkdirSync(dir);
  const file = path.join(dir, 'bad.jsonl');
  fs.writeFileSync(file, JSON.stringify({ type: 'session', version: 3, id: 's', cwd: dir, timestamp }) + '\n');
  grow(file, 0);
  const size = fs.statSync(file).size;
  for (const fields of [{ firstKeptEntryId: '' }, { firstKeptEntryId: 'missing', details: { context_reset: true } },
    { firstKeptEntryId: 'self', parentId: 'broken' }, { firstKeptEntryId: 'self', summary: ' ' }]) {
    fs.truncateSync(file, size);
    fs.appendFileSync(file, JSON.stringify({ type: 'compaction', id: 'self', parentId: 'old-0-259', summary: 'reset', timestamp, ...fields }) + '\n');
    expect(() => rotateTranscript(file, 's', validateTranscript, true)).toThrow(/Большая история/);
    expect(fs.readdirSync(dir)).toEqual(['bad.jsonl']);
  }
  fs.truncateSync(file, size);
  fs.appendFileSync(file, JSON.stringify({ type: 'compaction', id: 'reset', parentId: 'old-0-259', summary: 'reset',
    timestamp, tokensBefore: 10, firstKeptEntryId: '', details: { context_reset: true } }) + '\n');
  rotateTranscript(file, 's', validateTranscript);
  expect(JSON.parse(records(file, true).next().value!.line).firstKeptEntryId).toBe('reset');
});
