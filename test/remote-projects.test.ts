import {it,expect} from 'vitest';
import {isProjectless,projectDirectories,projectName,projectTarget} from '../services/hub/remote-projects.js';
const id='11111111-2222-3333-4444-555555555555';
it('hides known app-owned UUID workspaces but keeps UUID-named real projects',()=>{
  const old='/Users/u/.local/share/enki/chats/'+id,current='/Users/u/.local/share/enki/workspaces/chats/'+id,real='/workspace/'+id;
  const overview={projects:[old,current,real,'/workspace/Обычный']};
  expect(projectDirectories(overview)).toEqual([real,'/workspace/Обычный']);
  expect(projectName(old,overview)).toBe('Вне проекта');expect(projectName(real,overview)).toBe(id);
  expect(isProjectless('/workspace/enki/chats/'+id,overview)).toBe(false);
});
it('uses explicit Runtime roots with path boundaries and Windows path handling',()=>{
  expect(isProjectless('/owned/chats/'+id,{chatRoots:['/owned/chats']})).toBe(true);
  expect(isProjectless('/owned/chats-other/'+id,{chatRoots:['/owned/chats']})).toBe(false);
  expect(isProjectless('C:\\APP\\chats\\'+id,{chatRoots:['c:\\app\\chats']})).toBe(true);
});
it('emits exactly one target mode and validates empty selections',()=>{
  expect(projectTarget('outside','old','unused')).toEqual({projectless:true});
  expect(projectTarget('new','old',' Новый ')).toEqual({projectName:'Новый'});
  expect(projectTarget('project','/work','unused')).toEqual({directory:'/work'});
  expect(()=>projectTarget('new','',' ')).toThrow();expect(()=>projectTarget('project','','')).toThrow();
});
