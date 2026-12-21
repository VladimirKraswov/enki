import {it,expect} from 'vitest';
import {compactWork,reasoningRuns} from '../services/hub/remote-work.js';
const row=(id:string,parts:any[],role='assistant',modelID='m')=>({info:{id,role,modelID,sessionID:'s',providerID:'p'},parts});
const r=(id:string)=>({id,type:'reasoning',text:id});
it('compacts adjacent work across messages without mutating the transcript or changing part order',()=>{
  const original=[row('a',[r('one'),r('two')]),row('b',[{id:'t',type:'tool'}]),row('c',[r('three')])];
  const before=JSON.stringify(original),result=compactWork(original);
  expect(result).toHaveLength(1);expect(result[0].parts.map(p=>p.id)).toEqual(['one','two','t','three']);
  expect(JSON.stringify(original)).toBe(before);
  expect(reasoningRuns(result[0].parts).map(p=>p.type)).toEqual(['reasoning','tool','reasoning']);
  expect(reasoningRuns(result[0].parts)[0]).toMatchObject({text:'one\n\ntwo',count:2});
});
it('never groups across a user message, final answer, model switch or error',()=>{
  const rows=[row('a',[r('one')]),row('b',[{type:'text',text:'Ответ'}]),row('c',[r('two')]),row('u',[], 'user'),row('d',[r('three')]),row('e',[r('four')],'assistant','other')];
  expect(compactWork(rows)).toHaveLength(rows.length);
  const error={...row('err',[r('err')]),info:{...rows[0].info,id:'err',error:{message:'Ошибка'}}};
  expect(compactWork([rows[0],error,rows[0]])).toHaveLength(3);
});
