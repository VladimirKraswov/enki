import { expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { newRemoteProject } from '../src/remote/project.ts';
import {targetMode,managedChat} from '../src/remote/projects.ts';
import { resolveHubRecipient, resolveHubTarget } from '../src/extensions/hub-exchange.ts';

it('requires one explicit creation/move target and classifies only managed roots',()=>{
 expect(targetMode({projectless:true})).toBe('outside');expect(targetMode({directory:'/work'})).toBe('project');expect(targetMode({projectName:'New'})).toBe('new');
 for(const payload of [{},{projectless:'true'},{projectless:true,directory:'/work'},{projectless:true,projectName:'New'},{directory:'/work',projectName:'New'}])expect(()=>targetMode(payload)).toThrow();
 expect(managedChat('/owned/chats/id',['/owned/chats'])).toBe(true);expect(managedChat('/owned/chats-other/id',['/owned/chats'])).toBe(false);
});

it('selects the supplied alias and exact named chat under the selected project, never a recent one',()=>{
 const device={id:'42',name:'Энки Ольга',alias:'Энки Ольга',technicalName:'Enki Mac',online:true,overview:{projects:['/dev/Литор','/dev/Other'],sessions:[
  {id:'recent',title:'Задача',directory:'/dev/Other'}, {id:'right',title:'Задача',directory:'/dev/Литор'}]}};
 const devices=[device,{id:'43',name:'Mac'},{id:'44',name:'Mac'}];
 expect(resolveHubRecipient(devices,'  эНКИ  ольга ').id).toBe('42');
 expect(resolveHubTarget({devices},'42','литор')).toMatchObject({directory:'/dev/Литор'});
 expect(resolveHubTarget({devices},'42','литор','задача')).toMatchObject({session:'right',directory:'/dev/Литор'});
 expect(()=>resolveHubTarget({devices},'42',undefined,'задача')).toThrow('несколько совпадений');
 expect(()=>resolveHubRecipient(devices,'Mac')).toThrow('неоднозначно');
 expect(()=>resolveHubTarget({devices},'42','другой проект','задача')).toThrow('совпадений нет');
});

it('creates only a new leaf in the destination, refuses collisions, path escapes and symlink roots',()=>{
 const temp=fs.mkdtempSync(path.join(os.tmpdir(),'enki-project-'));
 try {
  const root=path.join(temp,'projects');const project=newRemoteProject('Литор',root);
  fs.writeFileSync(path.join(project,'keep'),'old');
  expect(()=>newRemoteProject('Литор',root)).toThrow('уже существует');
  expect(fs.readFileSync(path.join(project,'keep'),'utf8')).toBe('old');
  for(const name of ['../wrong','a/b','a\\b','.','C:folder','NUL']) expect(()=>newRemoteProject(name,root)).toThrow();
  fs.symlinkSync(root,path.join(temp,'link'),'junction');expect(()=>newRemoteProject('new',path.join(temp,'link'))).toThrow();
  expect(fs.readdirSync(root)).toEqual(['Литор']);
 } finally {fs.rmSync(temp,{recursive:true,force:true});}
});
