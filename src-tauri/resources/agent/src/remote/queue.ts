// Mobile queue operations reuse the desktop queue authority and stored files.
import type {Runtime} from '../core/runtime.ts';
import type {RemoteCommand} from './sync.ts';
import {isReadOnlyOrigin,type PromptPart,type QueueStateDTO} from '../protocol.ts';
const reply=(state:QueueStateDTO|null,id:string)=>({itemId:id,item:state?.items.find(i=>i.id===id)});

export function remoteQueueCommand(runtime:Runtime,command:RemoteCommand,addParts:PromptPart[]=[]) :unknown {
  const record=command.session ? runtime.catalog.get(command.session) : null;
  if(!record || isReadOnlyOrigin(record.origin))throw Error('Чат недоступен для изменения.');
  const p=command.payload,id=p.item;
  if(typeof id!=='string' || runtime.queue.ownerOf(id)!==record.id)throw Error('Запрос не найден в очереди этого чата.');
  const item=runtime.queue.state(record.id).items.find(i=>i.id===id);
  if(!item || JSON.stringify([item.text,item.model,item.attachments])!==JSON.stringify(p.expected))
    throw Error('Очередь изменилась. Обновите данные перед действием.');
  if(item.state==='sending')throw Error('Этот запрос уже отправляется.');
  if(command.kind==='queue.remove') {
    if(item.held)throw Error('Сначала закройте редактор этого запроса.');
    runtime.queue.remove(id);return {removed:id};
  }
  if(item.state!=='ready')throw Error('Отправка не подтверждена. Сначала проверьте историю.');
  if(['queue.hold','queue.edit','queue.release'].includes(command.kind) && Buffer.byteLength(JSON.stringify(item))>220000)
    throw Error('Запрос слишком длинный для мобильного редактора. Откройте его на компьютере.');
  if(command.kind==='queue.hold') {
    if(item.held && p.takeOver!==true)throw Error('Запрос уже открыт на доработку.');
    return reply(runtime.queue.hold(id),id);
  }
  if(command.kind==='queue.release')return reply(runtime.queue.release(id),id);
  if(command.kind==='queue.edit' || p.editing===true) {
    if(!item.held)throw Error('Редактор этого запроса уже закрыт. Обновите очередь.');
    if(typeof p.text!=='string' || (!p.text.trim() && !item.attachments?.length && !addParts.length))throw Error('Введите текст запроса.');
    if(p.text.length>200000 || Buffer.byteLength(JSON.stringify({...item,text:p.text}))>220000)
      throw Error('Текст слишком длинный для мобильного редактора.');
  } else if(item.held)throw Error('Сначала закройте редактор этого запроса.');
  if(command.kind==='queue.steer') {
    const preview=runtime.registry.live(record.id)?.remotePreview();
    if(!runtime.dispatcher.inFlight(record.id) || !preview?.canSteer || preview.turn!==p.turn)
      throw Error('Текущее задание изменилось. Запрос сохранён в очереди.');
    if(p.editing===true)runtime.queue.edit(id,{text:p.text as string,...(addParts.length?{addParts}:{})});
    return {receipt:runtime.queue.steer(id)};
  }
  if(command.kind==='queue.edit') {
    runtime.queue.edit(id,{text:p.text as string,...(addParts.length?{addParts}:{})});
    return reply(runtime.queue.release(id),id);
  }
  throw Error('Неизвестное действие с очередью.');
}
