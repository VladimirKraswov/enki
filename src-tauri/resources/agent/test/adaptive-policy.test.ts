import {expect,it} from 'vitest';
import {selectPlaybook,reviewGap,type ReviewFacts} from '../src/policy/playbooks.ts';
import {localLessonTexts,relevantIds,taskQuery} from '../src/policy/lesson-selection.ts';
import {resolveHarness,validProfiles} from '../src/harness-profile.ts';

// Fixed inputs and independent expected results. Never count these as solved
// programming tasks or live model responses.
const tasks={
  fix:['Исправь сбой загрузки','Почини сортировку','Устрани ошибку парсера','Исправь TS2304','Fix date parsing','Проверь регрессию экспорта','Исправь неправильную сумму','Почини обработку null','Устрани ошибку округления','Repair broken import'],
  ui:['Сделай кнопку крупнее','Исправь интерфейс','Проверь вёрстку','Переделай экран входа','Обнови CSS','Почини адаптив','Redesign layout','Fix button','Проверь viewport','Исправь верстку меню'],
  release:['Выпусти версию','Опубликуй пакет','Проверь релиз','Собери релиз','Publish the app','Release version','Исправь сборку релиза','Обнови релиз','Выпусти исправление','/finish Опубликуй новую версию'],
  infra:['Обнови сервер','Проверь кластер','Настрой nginx','Deploy staging','Исправь инфраструктуру','Проверь Docker','Обнови Proxmox','Почини сервер','Проверь systemd','Проверь прокси'],
  none:['Что такое релиз?','Как исправить ошибку?','Расскажи про Docker','Объясни как исправить кнопку','Только анализ. Исправь?','Не меняй сервер','Проверь интерфейс без изменений','Сколько будет дважды два','Дай только план: обнови сервер','Где настройки?','Остановись. Обнови сервер','Напиши стихотворение про кнопку'],
};
for(const [expected,inputs] of Object.entries(tasks))it.each(inputs)(`route ${expected}: %s`,text=>{
  expect(selectPlaybook(text)??'none').toBe(expected);
});
const verified:ReviewFacts={changed:true,tested:true,built:true,published:true,visual:true,risk:false,pending:false,contradiction:false};
for(const [book,gap] of [['fix',{tested:false}],['release',{built:false}],['ui',{visual:false}],['infra',{risk:true}]] as const){
  it(`${book}: no second pass without risk`,()=>expect(reviewGap(book,verified)).toBeUndefined());
  it(`${book}: detect unmet evidence`,()=>expect(reviewGap(book,{...verified,...gap})).toBeTruthy());
}
it('inherits and independently overrides profile fields without changing provider or grants',()=>{
  const p={providerID:'local-f',modelID:'a'};
  expect(resolveHarness([],p.providerID,p.modelID)).toMatchObject({compact:true,project:true,review:'standard',hints:false});
  expect(resolveHarness([{...p,instructions:'full',tools:'full',review:'strict'}],p.providerID,p.modelID)).toMatchObject({compact:false,compactTools:false,project:true,review:'strict'});
  expect(resolveHarness([{...p,review:'strict'}],'other','a').review).toBe('standard');
  for(const field of [{threshold:96},{threshold:29},{threshold:68.5},{review:'auto'},{access:'full'},{note:'a'.repeat(801)},{endpoint:'cloud'}])expect(validProfiles([{...p,...field}])).toBe(false);
  expect(validProfiles([p,p])).toBe(false);
});
it('compares a fixed retrieval trace with and without topic selection and checks misses and false positives',()=>{
  const rows=[{id:'compiler',text:'TS2304 resolveInput диагностика компилятора'}, {id:'cache',text:'TS2554 projectCache проверка кэша'}, {id:'voice',text:'Диктовка потеряла начало фразы'}];
  const trace=[['Исправь TS2304 resolveInput','compiler'],['Продолжай','compiler'],['Проверь TS2554 projectCache','cache'],['Дальше','cache'],['Диктовка потеряла начало фразы','voice'],['Что такое projectCache?',''],['Продолжай',''],['Цвет кнопки','']];
  let previous='',miss=0,extra=0,baselineExtra=0;
  for(const [prompt,expected] of trace){
    const topic=taskQuery(prompt,previous);previous=topic;
    const found=relevantIds(topic,rows);
    if(expected&&!found.includes(expected))miss++;
    extra+=found.filter(id=>id!==expected).length;
    baselineExtra+=rows.filter(row=>row.id!==expected).length;
  }
  expect({miss,extra,baselineExtra}).toEqual({miss:0,extra:0,baselineExtra:19});
});
it('uses project symbols, exact diagnostic codes, recency and explicit continuation, not unrelated topics',()=>{
  const rows=[{text:'TS2304: parseRegistry упал'},{text:'TS2554: parseRegistry'},{text:'Срок сертификата'}];
  expect(localLessonTexts('Проверь TS2554 parseRegistry',rows)).toEqual(['TS2554: parseRegistry']);
  const now=Date.now();expect(localLessonTexts('parseRegistry', [{text:'parseRegistry old',created:now-200*86400000},{text:'parseRegistry new',created:now}])[0]).toBe('parseRegistry new');
  const choices=[{id:'registry',text:'parseRegistry TS2554'},{id:'voice',text:'Распознавание голоса'}];
  expect(relevantIds(taskQuery('Продолжай','Исправь parseRegistry TS2554'),choices)).toEqual(['registry']);
  expect(relevantIds(taskQuery('Распознавание голоса','Исправь parseRegistry TS2554'),choices)).toEqual(['voice']);
  expect(relevantIds(taskQuery('Что такое parseRegistry?',''),choices)).toEqual([]);
});
