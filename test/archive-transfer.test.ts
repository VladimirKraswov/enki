import {describe, expect, it, vi} from 'vitest';
import {createHash, randomUUID} from 'node:crypto';
import {Blob} from 'node:buffer';
import {stageArchive} from '../src/attachments/archive';
import type {DraftAttachment} from '../src/attachments/drafts';
const fake=vi.hoisted(()=>({invoke:vi.fn()}));
vi.mock('@tauri-apps/api/core',()=>fake);
vi.mock('../src/native/platform',()=>({isNative:()=>true}));
const context={serverHome:'/fixture',endpoint:'local'};
const file=(blob:Blob)=>({blob,name:'test.zip'}) as unknown as DraftAttachment;
describe('binary archive transfer',()=>{
 it('passes the full 50 MiB in ordered bounded chunks without reading the whole blob',async()=>{
 const bytes=Buffer.alloc(50*1024**2,0x61);bytes.write('PK\x03\x04'); const blob=new Blob([bytes]);
 vi.spyOn(blob,'arrayBuffer').mockRejectedValue(Error('must slice')); const hash=createHash('sha256'); let size=0,count=0;
 fake.invoke.mockImplementation(async(cmd,payload,opts)=>{if(cmd==='archive_chunk'){const part=Buffer.from(payload);expect(+opts.headers['x-archive-offset']).toBe(size);expect(part.length).toBeLessThanOrEqual(2*1024*1024);size+=part.length;count++;hash.update(part);return;}
 expect(cmd).toBe('stage_archive');const path=`/tmp/attachments/${payload.meta.id}/archive.zip`;return {version:1,name:'test.zip',path,url:`file://${path}`,size,sha256:hash.digest('hex'),remote:false};});
 const result=await stageArchive(file(blob),context);expect(result.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));expect(count).toBe(25);
 });
 it('honours cancellation after an accepted chunk, before commit',async()=>{const controller=new AbortController();const calls:string[]=[];fake.invoke.mockImplementation(async cmd=>{calls.push(cmd);if(cmd==='archive_chunk')controller.abort(Error('cancelled'));});await expect(stageArchive(file(new Blob(['PK12'])),context,controller.signal)).rejects.toThrow('cancelled');expect(calls).toEqual(['archive_chunk','archive_discard']);});
 it('discards the same transfer on failure and never commits it',async()=>{const seen:string[]=[];let id=randomUUID() as string;fake.invoke.mockImplementation(async(cmd,payload,opts)=>{seen.push(cmd);if(cmd==='archive_chunk'){id=opts.headers['x-archive-id'];throw Error('interrupted');}expect(payload.id).toBe(id);});await expect(stageArchive(file(new Blob(['PK12'])),context)).rejects.toThrow('interrupted');expect(seen).toEqual(['archive_chunk','archive_discard']);});
});
