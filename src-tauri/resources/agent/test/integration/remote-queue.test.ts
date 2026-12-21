import {it,expect} from 'vitest';
import {harness} from '../helpers.ts';
import {fauxAssistantMessage} from '../../src/sdk/testing.ts';
import {remoteQueueCommand} from '../../src/remote/queue.ts';
it('mobile editing preserves real stored attachments until the queued prompt is dispatched',async()=>{
  const h=await harness();
  try {
    const directory=h.project('remote-queue'),created=await h.request<{id:string}>('POST','/sessions',{directory,model:h.model()}),session=created.body.id;
    h.runtime.queue.importItem(session,directory,{id:'mobile-edit',text:'Исходный запрос',model:h.model(),state:'ready',parts:[{type:'file',filename:'notes.txt',mime:'text/plain',url:'data:text/plain;base64,'+Buffer.from('Сохранённое вложение').toString('base64')}]},'Тестовая пауза');
    const original=h.runtime.queue.state(session).items[0];
    const send=(kind:string,extra:Record<string,unknown>={})=>remoteQueueCommand(h.runtime,{id:'mobile-'+kind,kind,session,payload:{item:original.id,expected:[original.text,original.model,original.attachments],...extra}});
    h.runtime.queue.importItem(session,directory,{id:'large-other',text:'Я'.repeat(150000),model:h.model(),state:'ready',parts:[]},'Тестовая пауза');
    const held=send('queue.hold');expect(Buffer.byteLength(JSON.stringify(held))).toBeLessThan(2000);
    expect(h.runtime.queue.state(session).items[0].held).toBe(true);
    h.runtime.queue.remove('large-other');
    send('queue.edit',{text:'Проверить доработанный запрос'});
    const edited=h.runtime.queue.state(session).items[0];expect(edited.text).toBe('Проверить доработанный запрос');expect(edited.attachments).toEqual(original.attachments);expect(edited.held).not.toBe(true);
    let context='';h.scripted.setResponses([async c=>{context=JSON.stringify(c.messages);return fauxAssistantMessage('Проверено');}]);
    h.runtime.queue.resume(session);
    expect((await h.waitReceipt('queue-mobile-edit-1',['completed','failed','rejected'])).state).toBe('completed');
    expect(context).toContain('Проверить доработанный запрос');expect(context).toContain('Сохранённое вложение');
    expect(h.runtime.queue.state(session).items).toEqual([]);
  }finally {await h.stop();}
});
