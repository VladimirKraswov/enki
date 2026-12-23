import {it,expect} from 'vitest';
import {collect} from '../src/preview/index.ts';
import fs from 'node:fs/promises';import os from 'node:os';import path from 'node:path';
it('packages explicit public assets only; rejects links, secrets, traversal and denied reads',async()=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'preview-'));
 try{
   await fs.writeFile(path.join(root,'index.html'),'site');await fs.writeFile(path.join(root,'bundle.js'),'site');await fs.writeFile(path.join(root,'config.js'),'const apiKey="private-fixture"');
   const {manifest,chunks}=await collect(root,'.',['index.html','bundle.js'],[],true);
   expect(Object.keys(manifest)).toEqual(['index.html','bundle.js']);expect(chunks.size).toBe(1);
   for(const p of ['.env','../index.html','config.js','file.key','/index.html','sub/.secret.json','sub/../index.html','node_modules/main.js'])await expect(collect(root,'.',[p],[],true)).rejects.toThrow();
   await expect(collect(root,'.',['index.html'],[{permission:'read',pattern:'*',action:'deny'}],true)).rejects.toThrow();
   if(process.platform!=='win32'){
    await fs.symlink('index.html',path.join(root,'link.html'));await expect(collect(root,'.',['link.html'],[],true)).rejects.toThrow();
    await fs.link(path.join(root,'index.html'),path.join(root,'hard.html'));await expect(collect(root,'.',['hard.html'],[],true)).rejects.toThrow();
   }
 }finally{await fs.rm(root,{recursive:true,force:true});}
});
