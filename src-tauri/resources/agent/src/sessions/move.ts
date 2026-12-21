// Publish the target transcript before repointing metadata. Until the DB
// commits BOTH paths remain valid; a crash cannot strand a chat without history.
import fs from "node:fs";
import path from "node:path";
import type { SessionRecord } from "./catalog.ts";
import {syncOwnedFile,syncOwnedDirectory} from '../platform/owned-sync.ts';

export function stageSessionTranscript(record:SessionRecord,sourceDir:string,targetDir:string) {
  const source=record.sessionFile;
  if(!source)return {file:null,commit:()=>{},rollback:()=>{}};
  if(path.dirname(source)!==sourceDir)throw Error('Транскрипт сессии находится вне её каталога Enki; перенос отменён.');
  const stat=fs.lstatSync(source);
  if(!stat.isFile() || stat.isSymbolicLink())throw Error('Транскрипт сессии не является обычным файлом; перенос отменён.');
  const target=path.join(targetDir,path.basename(source));
  if(path.resolve(target)===path.resolve(source))return {file:source,commit:()=>{},rollback:()=>{}};
  const same=(file:string)=>{try{const value=fs.lstatSync(file);return value.isFile() && !value.isSymbolicLink() && stat.ino!==0 && value.ino===stat.ino && value.dev===stat.dev;}catch{return false;}};
  let created=false;
  if(fs.existsSync(target)) {
    // An unfinished pre-commit attempt may already have linked this exact file.
    if(!same(target))throw Error('В целевом проекте уже есть транскрипт с таким именем; перенос отменён.');
  } else {fs.linkSync(source,target);created=true;}
  try {syncOwnedFile(target);syncOwnedDirectory(targetDir);}
  catch(error){if(created && same(target))fs.unlinkSync(target);throw error;}
  return {file:target,
    commit:()=>{if(same(source) && same(target)){fs.unlinkSync(source);syncOwnedDirectory(sourceDir);}},
    rollback:()=>{if(created && same(target)){fs.unlinkSync(target);syncOwnedDirectory(targetDir);}},
  };
}

/** Compatibility helper for physical moves without a catalog transaction. */
export function moveSessionTranscript(record:SessionRecord,sourceDir:string,targetDir:string):string|null {
  const staged=stageSessionTranscript(record,sourceDir,targetDir);staged.commit();return staged.file;
}
