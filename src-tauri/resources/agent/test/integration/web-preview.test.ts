import {it,expect} from 'vitest';
import {writeFileSync} from 'node:fs';import {join} from 'node:path';
import {harness,newSession,promptCommand} from '../helpers.ts';
import type {Broker} from '../../src/control/broker.ts';
import {fauxAssistantMessage,fauxToolCall} from '../../src/sdk/testing.ts';

it('publishes only named output through the scoped broker and returns a stable link without a new chat',async()=>{
  const ops:string[]=[];let session='',link='';
  const broker:Broker={kind:'supervisor',available:()=>true,async call<T>(method:string,args:Record<string,unknown>):Promise<T>{
    if(method==='hub.identity')return {scope:'fixture'} as T;
    if(args.path==='model-services/catalog')return {schema:1,routes:[]} as T;
    if(args.path!=='remote/preview')return {} as T;
    const b=args.body as Record<string,unknown>;expect(args.scope).toBe('fixture');expect(b.session).toBe(session);ops.push(String(b.action));
    if(b.action==='missing')return {missing:b.hashes} as T;
    if(b.action==='chunk'){expect(Buffer.from(String(b.data),'base64').toString()).toBe('<h1>test</h1>');return {hash:b.hash} as T;}
    expect(Object.keys(b.files as object)).toEqual(['index.html']);return {id:'a'.repeat(32),rev:1,browserOrigin:'https://fixture.invalid:8444',title:'Site'} as T;
  }};
  const h=await harness({broker});
  try{
    const dir=h.project('site');writeFileSync(join(dir,'index.html'),'<h1>test</h1>');writeFileSync(join(dir,'secret.js'),'not uploaded');
    session=await newSession(h,dir,{permission:[{permission:'*',pattern:'*',action:'allow'}]});
    h.scripted.setResponses([fauxAssistantMessage([fauxToolCall('web_preview',{action:'create',directory:'.',entry:'index.html',title:'Site'})],{stopReason:'toolUse'}),async ctx=>{const r=ctx.messages.findLast(m=>m.role==='toolResult');if(r?.role==='toolResult'&&r.content[0].type==='text')link=JSON.parse(r.content[0].text).url;return fauxAssistantMessage('OK');}]);
    await h.command(promptCommand(h,'site-1',session,dir,'Дай ссылку для телефона.'));expect((await h.waitReceipt('site-1',['failed','completed'])).state).toBe('completed');
    expect(ops).toEqual(['missing','chunk','create']);expect(link).toBe('https://fixture.invalid:8444/preview/'+'a'.repeat(32)+'/latest/');
  }finally{await h.stop();}
});
