import assert from 'node:assert/strict';
import {it} from 'vitest';
import {readRemoteImage} from '../src/remote/snapshot.ts';
function fixture(url='data:image/png;base64,'+'A'.repeat(500000)) {
  return {catalog:{get:(id:string)=>id==='session'?{id}:null},registry:{historyPage:(record:{id:string},limit:number)=>{
    assert.equal(record.id,'session');assert.equal(limit,100);
    return {messages:[{info:{id:'message'},parts:[{type:'file',id:'part',mime:'image/png',url}]}]};
  }}};
}
it('reads only exact session/message/part IDs and fits each existing receipt budget',()=>{
  const runtime=fixture(),payload={message:'message',part:'part'};
  const a=readRemoteImage(runtime as never,'session',payload);
  assert.equal(a.offset,0);assert.equal(a.next,192*1024);assert.ok(Buffer.byteLength(JSON.stringify(a))<256*1024);
  const b=readRemoteImage(runtime as never,'session',{...payload,offset:a.next});
  assert.equal(a.digest,b.digest);assert.equal(b.offset,a.next);
  assert.throws(()=>readRemoteImage(runtime as never,'other',payload));
  assert.throws(()=>readRemoteImage(runtime as never,'session',{...payload,message:'other'}));
  assert.throws(()=>readRemoteImage(runtime as never,'session',{...payload,part:'other'}));
});
it('rejects local paths, arbitrary URLs, SVG, oversized and invalid offset requests',()=>{
  const payload={message:'message',part:'part'};
  for(const url of ['file:///private/image.png','https://example.com/a.png','data:image/svg+xml;base64,PHN2Zz4=','data:image/png;base64,'+'A'.repeat(32_000_000)])
    assert.throws(()=>readRemoteImage(fixture(url) as never,'session',payload));
  for(const offset of [-1,0.5,Number.NaN,999999,'0'])assert.throws(()=>readRemoteImage(fixture() as never,'session',{...payload,offset}));
});
