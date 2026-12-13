import {it,expect} from 'vitest';
import {pack,unpack} from '../src/attachments/modules/zipActions';
import {ZipWriter,BlobWriter,BlobReader} from '@zip.js/zip.js/lib/zip-native.js';
const signal = new AbortController().signal;
function item(name:string){const blob=new Blob(['Привет '+name]);return {name,blob,id:name,size:blob.size,mime:''};}
it('round trips binary-safe UTF-8 draft files and aborts on cancellation',async()=>{
 const [zip]=await pack([item('раз.txt'),item('two.md')],signal);
 const result=await unpack(zip,signal);
 expect(result.map(file=>file.name)).toEqual(['раз.txt','two.md']);
 expect(await result[0].text()).toBe('Привет раз.txt');
 await expect(unpack(zip,AbortSignal.abort())).rejects.toMatchObject({name:'AbortError'});
});
it('refuses ambiguous flattened names, traversal and excess file counts before replacing anything',async()=>{
 for (const [names,reason] of [[['a/x','b/X'],/Повтор/],[['../escape'],/Небезопасное/],[Array.from({length:13},(_,i)=>`x${i}`),/12 файлов/]] as const) {
  const writer=new ZipWriter(new BlobWriter(),{useWebWorkers:false});
  for (const name of names) await writer.add(name,new BlobReader(new Blob(['data'])));
  await expect(unpack(await writer.close(),signal)).rejects.toThrow(reason);
 }
});
