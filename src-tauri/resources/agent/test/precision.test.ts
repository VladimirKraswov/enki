import {it,expect} from 'vitest';
import {contractFor,formatMismatch,restrictPayload} from '../src/policy/precision.ts';
import {resolveHarness,validProfiles} from '../src/harness-profile.ts';
it('defaults only the exact local Flash Next route and respects rollback',()=>{
  const providerID='local-qwen',modelID='qwen38-flash-next';
  expect(resolveHarness([],providerID,modelID).precision).toBe(true);
  expect(resolveHarness([],providerID,modelID+'-old').precision).toBe(false);
  expect(resolveHarness([],'remote',modelID).precision).toBe(false);
  expect(resolveHarness([{providerID,modelID,precision:'off'}],providerID,modelID).precision).toBe(false);
  expect(validProfiles([{providerID,modelID,precision:1}])).toBe(false);
});
it.each(['Исправь ошибку в case.js. Только анализ.','Измени файл ../sample.ts','Исправь ошибку в /tmp/a.ts','Измени файл sample.js, если нужно','Проверь case.js. Ответь только JSON.','Как изменить файл sample.js?','Покажи пример: «Ответь только ГОТОВО.»','Проверь. Ответь только ГОТОВО. Потом запусти тесты.','Исправь файл my.test.ts.'])('leaves ambiguous requests alone: %s',s=>expect(contractFor(s)).toEqual({}));
it.each(['8100','2.0.61','0','AB-23'])('preserves exact correction %s',v=>{
  const c=contractFor(`Уточняю: вместо 900 выбери ${v}. Ответь только новым значением.`);
  expect(c.tools).toEqual([]);expect(formatMismatch(c,v,false)).toBe(false);expect(formatMismatch(c,'900',false)).toBe(true);
});
it('understands conditional output and does not treat a failure token as proof',()=>{
  const c=contractFor('Исправь ошибку в case.js. Только read и edit, без запуска команд. Ответь только ПАТЧ, если файл изменён, иначе НЕТ.');
  expect(c).toMatchObject({target:'case.js',tools:['read','edit'],values:['ПАТЧ','НЕТ']});
  expect(formatMismatch(c,'ПАТЧ',false)).toBe(true);expect(formatMismatch(c,'НЕТ',true)).toBe(true);expect(formatMismatch(c,'ПАТЧ',true)).toBe(false);
});
it('does not expose tools in a text-only provider request or mutate the next request',()=>{
  const read={function:{name:'read'}},payload={tools:[read,{function:{name:'bash'}}],parallel_tool_calls:true,tool_choice:'auto',messages:[1]};
  expect(restrictPayload(payload,[])).toEqual({messages:[1]});
  expect(restrictPayload(payload,['read'])?.tools).toEqual([read]);
  expect(payload.tools).toHaveLength(2);expect(restrictPayload(payload)).toBeUndefined();
});
