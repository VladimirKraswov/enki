import path from 'node:path';
import fs from 'node:fs';
import {randomUUID} from 'node:crypto';
import type {Runtime} from '../core/runtime.ts';
import type {RuntimePaths} from '../platform/paths.ts';
import {isReadOnlyOrigin} from '../protocol.ts';
import {validDirectory} from '../platform/paths.ts';
import {newRemoteProject} from './project.ts';

export function chatRoots(paths:RuntimePaths):string[] {
  return [...new Set([paths.chats,paths.legacyChats,path.join(paths.data,'chats')].flatMap(root=>{
    try{return [root,fs.realpathSync(root)];}catch{return [root];}
  }))];
}
export function managedChat(directory:string,roots:string[]):boolean {
  return roots.some(root=>{const relative=path.relative(root,directory);return !!relative && relative!=='..' && !relative.startsWith('..'+path.sep) && !path.isAbsolute(relative);});
}
export function targetMode(payload:Record<string,unknown>):'outside'|'new'|'project' {
  if(payload.projectless!==undefined && typeof payload.projectless!=='boolean')throw Error('Некорректный режим проекта.');
  const modes=[payload.projectless===true,payload.projectName!==undefined,payload.directory!==undefined];
  if(modes.filter(Boolean).length!==1)throw Error('Выберите чат вне проекта, существующую папку или новый проект.');
  return modes[0]?'outside':modes[1]?'new':'project';
}
export async function moveRemoteSession(runtime:Runtime,session:string,payload:Record<string,unknown>) {
  const record=runtime.catalog.get(session);
  if(!record || isReadOnlyOrigin(record.origin))throw Error('Чат недоступен для переноса.');
  if(record.workshop)throw Error('Мастерская закреплена и не переносится из удалённого интерфейса.');
  if(payload.from!==record.directory)throw Error('Чат уже перенесён. Обновите данные.');
  if(runtime.retained(session))throw Error('Дождитесь окончания работы и очистите очередь перед переносом.');
  const mode=targetMode(payload);
  if(mode==='outside' && managedChat(record.directory,chatRoots(runtime.paths)))return record;
  let directory:string;
  if(mode==='new')directory=newRemoteProject(payload.projectName);
  else if(mode==='outside')directory=runtime.prepareChatWorkspace(randomUUID()).directory;
  else {
    if(typeof payload.directory!=='string' || !path.isAbsolute(payload.directory) || !validDirectory(payload.directory) || managedChat(payload.directory,chatRoots(runtime.paths)))
      throw Error('Выберите существующую папку проекта.');
    directory=payload.directory;
  }
  let moved;
  try {moved=await runtime.registry.moveToDirectory(session,directory);}
  catch(error){
    if(mode==='new'){try{fs.rmdirSync(directory);}catch{/* Never remove populated projects. */}}
    throw error;
  }
  runtime.scheduler.rehome(session,directory);return moved;
}
