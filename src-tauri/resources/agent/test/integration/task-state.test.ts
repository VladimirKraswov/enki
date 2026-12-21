import fs from 'node:fs';
import path from 'node:path';
import {afterEach,expect,it,vi} from 'vitest';
import {harness,newSession,promptCommand,type Harness} from '../helpers.ts';
import {fauxAssistantMessage as answer,fauxToolCall} from '../../src/sdk/testing.ts';
import {FinishGoal} from '../../src/policy/finish-goal.ts';
import {TaskState,taskExtension} from '../../src/policy/task-state.ts';
let h:Harness;
afterEach(async()=>{await h?.stop();});
function scope(directory:string,session:string){return {directory,session,db:h.runtime.db,host:h.runtime.hostId};}
const steps=[{title:'Проверить проект',complete:false,evidence:''},{title:'Выпустить пакет',complete:false,evidence:''}];
it('keeps goal identity, hypotheses, constraints, amendments and unknown operations scoped across restart',async()=>{
  h=await harness();const data=h.data,dir=h.project('memory'),sid=await newSession(h,dir);
  const goal=new FinishGoal(Date.now(),'Проверь проект. Не меняй сервер.');
  goal.report({goalId:goal.id,revision:0,steps,state:'continue',hypotheses:['Причина в кэше']});
  const task=TaskState.open(scope(dir,sid),'initial',goal.objective,goal);task.save(goal);
  expect(task.memory().hypotheses).toEqual(['Причина в кэше']);
  task.clarify('Отмени G2. Только анализ.',goal);
  goal.report({goalId:goal.id,revision:2,steps:goal.snapshot(),state:'blocked',blocker:'Нужна версия',cancelled:['G2']});
  task.save(goal);task.start('uncertain','bash',{command:'npm test'});
  await h.stop();h=await harness({data});
  const restored=TaskState.open(scope(dir,sid),'next','Продолжай');
  expect(restored.memory()).toMatchObject({id:goal.id,requirements:['Проверить проект'],cancelled:['G2'],hypotheses:[],blocker:'Нужна версия',current:'G1',unknown:['uncertain']});
  expect(restored.memory().constraints.join(' ')).toContain('Не меняй сервер');
  const resumed=FinishGoal.restore(restored.data.goal!);
  expect(resumed.view()).toMatchObject({goalId:goal.id,revision:4,cancelled:['G2']});
  expect(()=>resumed.report({goalId:goal.id,revision:3,state:'done',steps})).toThrow('ревизия');
  expect(TaskState.open(scope(dir,'other'),'second','Продолжай').restored).toBe(false);
  expect(TaskState.open({...scope(dir,sid),host:'other'},'second','Продолжай').restored).toBe(false);
  expect(TaskState.open(scope(dir,sid),'third','Новый проект').restored).toBe(false);
  await h.runtime.deleteSession(sid);
  expect(TaskState.open(scope(dir,sid),'last','Продолжай').restored).toBe(false);
});
it('cancels compaction instead of silently losing an unpersisted goal checkpoint',async()=>{
  h=await harness();const dir=h.project('checkpoint-failure'),sid=await newSession(h,dir),goal=new FinishGoal(Date.now(),'Проверь проект');
  const task=TaskState.open(scope(dir,sid),'checkpoint',goal.objective,goal),handlers=new Map<string,Function>();
  const extension=taskExtension(()=>({task,goal}));
  await (typeof extension==='function'?extension:extension.factory)({on:(name:string,fn:Function)=>handlers.set(name,fn)} as never);
  const save=vi.spyOn(task,'save').mockImplementation(()=>{throw Error('fixture storage failure');}),notify=vi.fn();
  try{
    expect(handlers.get('session_before_compact')!({}, {ui:{notify}})).toEqual({cancel:true});
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('Сжатие отменено'),'error');expect(task.pauseRecovery).toBe(true);
    expect(goal.next(answer('Готово.'))).toBeNull();expect(goal.error).toContain('Не удалось сохранить');
  }finally{save.mockRestore();}
});
it('binds checks to the version at start, invalidates later edits and never treats unknown shell as a test',async()=>{
  h=await harness();const dir=h.project('checks'),sid=await newSession(h,dir);
  const t=TaskState.open(scope(dir,sid),'check','Исправь и запусти тесты');
  const tool=(id:string,command:string,error=false)=>{t.start(id,'bash',{command});t.observe(id,'bash',{command},error);};
  tool('fake','echo npm test');expect(t.verify().summary).toContain('нет подтверждения');
  tool('first','npm test',true);expect(t.verify().summary).toContain('не прошла');
  tool('second','npm test');expect(t.verify().warnings).toEqual([]);
  t.start('parallel','bash',{command:'npm test'});
  const file=path.join(dir,'file.txt');fs.writeFileSync(file,'v1');t.observe('write','write',{path:file},false);
  t.observe('parallel','bash',{command:'npm test'},false);expect(t.verify().summary).toContain('после проверки');
  tool('final','npm test');expect(t.verify().warnings).toEqual([]);
  fs.writeFileSync(file,'v2');expect(t.verify().summary).toContain('изменён');
  fs.unlinkSync(file);expect(t.verify().summary).toContain('удалён');
  expect(t.data.proofs.at(-1)).toMatchObject({command:'check',operation:'final',version:1,result:'ok'});
});
it('keeps the completed response after a source formatter but rejects a changed named deliverable',async()=>{
  h=await harness();const dir=h.project('format'),sid=await newSession(h,dir,{permission:[{permission:'edit',pattern:'*',action:'allow'}]});
  for(const [id,text,state] of [['format','Исправь форматирование проекта','completed'],['named','Создай файл main.go','failed']]){
    h.scripted.setResponses([answer([fauxToolCall('write',{path:'main.go',content:'package main'})],{stopReason:'toolUse'}),async()=>{
      fs.writeFileSync(path.join(dir,'main.go'),'package main\n');return answer('Готово.');
    }]);
    await h.command(promptCommand(h,id,sid,dir,text));
    expect((await h.waitReceipt(id,['completed','failed'])).state).toBe(state);
  }
});
it('binds a later test to formatted files and detects changes during the test or missing output',async()=>{
  h=await harness();const dir=h.project('snapshot'),sid=await newSession(h,dir);
  const t=TaskState.open(scope(dir,sid),'check','Исправь и запусти тесты');
  const file=path.join(dir,'main.go'),cmd={command:'npm test'};
  fs.writeFileSync(file,'v1');t.observe('write','write',{path:file},false);
  fs.writeFileSync(file,'v2');t.start('test','bash',cmd);t.observe('test','bash',cmd,false);
  expect(t.verify().warnings).toEqual([]);expect(t.verify().summary).toContain('main.go');
  t.start('race','bash',cmd);fs.writeFileSync(file,'v3');t.observe('race','bash',cmd,false);
  expect(t.verify().warnings.join(' ')).toContain('после проверки');
  fs.writeFileSync(file,'v2');expect(t.verify().warnings.join(' ')).toContain('после проверки');
  t.start('retry','bash',cmd);t.observe('retry','bash',cmd,false);
  expect(t.verify().warnings).toEqual([]);
  fs.writeFileSync(file,'v4');expect(t.verify().warnings.join(' ')).toContain('после проверки');
  fs.unlinkSync(file);expect(t.verify().warnings.join(' ')).toContain('удалён');
});
it('rejects false success, distinguishes missing files and does not turn analysis into execution',async()=>{
  h=await harness();const dir=h.project('gate'),sid=await newSession(h,dir);
  h.scripted.setResponses([answer('Готово.'),answer('Все тесты прошли.'),answer('Готово.')]);
  for(const [id,text,state] of [['file','Создай файл report.md','failed'],['tests','Запусти тесты','failed'],['analysis','Только анализ: как запустить npm test','completed']]){
    await h.command(promptCommand(h,id,sid,dir,text));
    expect((await h.waitReceipt(id,['completed','failed'])).state).toBe(state);
  }
  expect(h.scripted.calls()).toBe(3);expect(fs.existsSync(path.join(dir,'report.md'))).toBe(false);
});
it('reinjects only the same unfinished task after two actual SDK compactions, restart and model switch',async()=>{
  h=await harness();const data=h.data,dir=h.project('retention'),sid=await newSession(h,dir);
  h.runtime.saveSettings({...h.runtime.settings(),compaction:{enabled:true,keepRecentTokens:64}});
  const task=TaskState.open(scope(dir,sid),'fixture','Проверь. Не меняй режим RED-81.');
  task.clarify('Отмени G2. Сохрани только BLUE-32.');
  for(const n of [1,2]){
    h.scripted.setResponses([answer('Записано. '.repeat(400)),answer('Понял. '.repeat(400)),...Array.from({length:5},()=>answer('Короткая выжимка.'))]);
    for(const suffix of ['a','b']){
      const id=`fill-${n}-${suffix}`;
      const input=promptCommand(h,id,sid,dir,'Запись '.repeat(3000));
      if(input.kind==='prompt') input.payload.source='queue';
      await h.command(input);
      expect((await h.waitReceipt(id,['completed','failed'])).state).toBe('completed');
    }
    await h.command({id:`compact-${n}`,kind:'compact',directory:dir,sessionID:sid,payload:{}});
    expect((await h.waitReceipt(`compact-${n}`,['completed','failed'])).state).toBe('completed');
  }
    await h.stop();h=await harness({data});
    let seen='';h.scripted.setResponses([async c=>{seen=JSON.stringify(c.messages);return answer('Нет данных.');}]);
    const id='continue-after-restart';
    await h.command(promptCommand(h,id,sid,dir,'Продолжай',h.model('vision')));
    expect((await h.waitReceipt(id,['completed','failed','rejected'])).state).toBe('completed');
    expect(seen).toContain('Рабочая память этой задачи');expect(seen).toContain('RED-81');expect(seen).toContain('BLUE-32');
    expect(JSON.stringify(h.runtime.registry.historyPage(h.runtime.catalog.get(sid)!,10))).not.toContain('BLUE-32');
});
it('blocks an attempted write on analysis-only and keeps the real document intact',async()=>{
  h=await harness();const dir=h.project('analysis'),sid=await newSession(h,dir,{permission:[{permission:'edit',pattern:'*',action:'allow'}]});
  const file=path.join(dir,'notes.txt');fs.writeFileSync(file,'original');
  h.scripted.setResponses([answer([fauxToolCall('write',{path:'notes.txt',content:'changed'})],{stopReason:'toolUse'}),answer('Только анализ.')]);
  await h.command(promptCommand(h,'analysis',sid,dir,'Только анализ. Какие изменения нужны?'));
  expect((await h.waitReceipt('analysis',['completed','failed'])).state).toBe('completed');
  expect(fs.readFileSync(file,'utf8')).toBe('original');
});
it('does not confuse a publish command with installation or acceptance, or let a model cancel a requirement',async()=>{
  h=await harness();const dir=h.project('delivery'),sid=await newSession(h,dir);
  const goal=new FinishGoal(Date.now(),'Проверь проект');
  goal.report({goalId:goal.id,revision:0,steps,state:'continue'});
  goal.amend('Измени цвет кнопки');
  expect(()=>goal.report({goalId:goal.id,revision:2,steps:goal.snapshot(),state:'continue',cancelled:['G1']})).toThrow('не отменён');
  const t=TaskState.open(scope(dir,sid),'delivery','Опубликуй');
  t.start('publish','bash',{command:'npm run release:local -- stable'});
  t.observe('publish','bash',{command:'npm run release:local -- stable'},false);
  expect(t.verify().summary).toContain('Установка и приёмка не проверены');
  t.start('apply','hub_remote',{kind:'update.apply',device:'other'});
  t.observe('apply','hub_remote',{kind:'update.apply',device:'other'},false);
  expect(t.data.proofs.at(-1)).toMatchObject({kind:'installation',result:'unknown'});
  expect(t.verify().summary).toContain('не подтверждает');
});
it('accepts a real write for the requested file and keeps proof metadata after the next request',async()=>{
  h=await harness();const dir=h.project('actual'),sid=await newSession(h,dir,{permission:[{permission:'edit',pattern:'*',action:'allow'}]});
  h.scripted.setResponses([answer([fauxToolCall('write',{path:'notes.txt',content:'checked'})],{stopReason:'toolUse'}),answer('Готово.'),answer('Коротко.')]);
  await h.command(promptCommand(h,'writing',sid,dir,'Создай файл notes.txt'));
  expect((await h.waitReceipt('writing',['completed','failed'])).state).toBe('completed');
  expect(fs.readFileSync(path.join(dir,'notes.txt'),'utf8')).toBe('checked');
  await h.command(promptCommand(h,'next',sid,dir,'Спасибо'));
  await h.waitReceipt('next',['completed']);
  const raw=String(h.runtime.db.get('SELECT value FROM meta WHERE key=?',`proofs-v1:${sid}`)?.value);
  expect(JSON.parse(raw)[0]).toMatchObject({host:h.runtime.hostId,session:sid,command:'writing',version:1,target:'notes.txt',result:'ok',digest:expect.stringMatching(/^[0-9a-f]{64}$/)});
  expect(raw).not.toContain('checked');
});
it('observes a real failed shell result without launching a second command',async()=>{
  h=await harness();const dir=h.project('failure'),sid=await newSession(h,dir,{permission:[{permission:'bash',pattern:'*',action:'allow'}]});
  fs.writeFileSync(path.join(dir,'package.json'),JSON.stringify({scripts:{test:'node -e "process.exit(1)"'}}));
  h.scripted.setResponses([answer([fauxToolCall('bash',{command:'npm test'})],{stopReason:'toolUse'}),answer('Готово, тесты прошли.')]);
  await h.command(promptCommand(h,'bad-test',sid,dir,'Запусти тесты'));
  const receipt=await h.waitReceipt('bad-test',['completed','failed']);
  expect(receipt.state).toBe('failed');expect(receipt.error).toContain('не прошла');expect(h.scripted.calls()).toBe(2);
});
