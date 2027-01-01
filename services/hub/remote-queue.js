export const queueExpected = item => [item.text,item.model,item.attachments];
export function queueAllowed(context,item) {
  const available=context.connected && context.online && !context.stale && !context.busy && context.capable;
  return {edit:!!available && item.state==='ready',remove:!!available && item.state!=='sending' && !item.held,
    steer:!!available && item.state==='ready' && !item.held && !!context.canSteer};
}
export class QueueUI {
  constructor({root,dialog,context,command,el,button,toast,model,apply,queueFiles=[],prepare,fieldBusy}) {
    Object.assign(this,{queueFiles,prepare,fieldBusy});
    Object.assign(this,{root,dialog,context,command,el,button,toast,model,apply});
    this.text=dialog.querySelector('textarea');this.status=dialog.querySelector('[role=status]');
    this.files=dialog.querySelector('.queue-edit-files');
    dialog.querySelector('[data-queue-save]').addEventListener('click',()=>void this.finish('queue.edit'));
    dialog.querySelector('[data-queue-steer]').addEventListener('click',()=>void this.finish('queue.steer'));
    for(const node of dialog.querySelectorAll('[data-queue-cancel]'))node.addEventListener('click',()=>void this.dismiss());
    dialog.addEventListener('cancel',event=>{event.preventDefault();void this.dismiss();});
    dialog.addEventListener('click',event=>{if(event.target===dialog)void this.dismiss();});
  }
  same(scope){const now=this.context();return now.device===scope.device && now.session===scope.session && now.selection===scope.selection;}
  close(){
    const edit=this.editing;this.editing=null;this.uncertain=false;if(this.dialog.open)this.dialog.close();
    requestAnimationFrame(()=>{if(!edit || !this.same(edit.scope))return;
      const row=[...this.root.children].find(node=>node.dataset.queueId===edit.item.id);
      if(row)this.root.scrollTop+=row.getBoundingClientRect().top-this.root.getBoundingClientRect().top;
    });
  }
  update() {
    const c=this.context(),blocked=this.pending || !c.connected || !c.online || c.stale || c.busy;
    this.dialog.querySelector('[data-queue-save]').disabled=!!blocked;
    this.dialog.querySelector('[data-queue-steer]').disabled=!!blocked || !c.canSteer;
    this.text.disabled=!!this.pending;
  }
  async run(kind,item,scope,extra={}) {
    if(!this.same(scope) || this.pending)return null;
    const c=this.context();
    if(!c.capable || !c.connected || !c.online || c.stale || c.busy){this.toast('Обновите Enki или дождитесь свежего снимка очереди.',true);return null;}
    this.pending=true;this.update();
    try {
      const result=await this.command(kind,{item:item.id,expected:queueExpected(item),...extra},scope.session);
      if(!this.same(scope))return null;
      const answer=result?.result;
      if(answer?.removed)this.apply({...this.queue,items:(this.queue?.items || []).filter(i=>i.id!==answer.removed)});
      else if(answer?.itemId)this.apply({...this.queue,items:(this.queue?.items || []).flatMap(i=>i.id===answer.itemId?(answer.item?[answer.item]:[]):[i])});
      return result;
    } finally {this.pending=false;if(this.same(scope))this.render(this.queue);else this.update();}
  }
  async open(item,scope) {
    if(item.held && !confirm('Этот запрос уже на доработке. Продолжить редактирование здесь?'))return;
    const result=await this.run('queue.hold',item,scope,{takeOver:!!item.held});
    const held=result?.result?.item;
    if(!held || !this.same(scope))return;
    this.queueFiles.length=0;this.text.dispatchEvent(new Event('enki-files'));
    this.editing={item:held,scope};this.uncertain=false;this.text.value=held.text;
    this.files.textContent=(held.attachments || []).length?'Вложения сохранены на компьютере: '+held.attachments.map(f=>f.name).join(', '):'Без вложений';
    this.status.textContent='Запрос удерживается в очереди и не отправится во время доработки.';
    this.dialog.showModal();this.update();this.text.focus();
  }
  async finish(kind) {
    const edit=this.editing;if(!edit || this.pending)return;
    if(this.fieldBusy?.()){this.status.textContent='Завершите диктовку.';return;}
    const text=this.text.value;
    if(!text.trim() && !edit.item.attachments?.length && !this.queueFiles.length){this.status.textContent='Введите текст запроса.';return;}
    this.status.textContent=kind==='queue.steer'?'Передаю корректировку…':'Сохраняю изменения…';
    const turn=this.context().turn;
    let attachments;
    if(this.queueFiles.length){
      this.pending=true;this.update();
      try{attachments=await this.prepare([...this.queueFiles],edit.item.model||this.model());}
      catch(e){this.status.textContent=e.message;return;}
      finally{this.pending=false;this.update();}
      if(this.editing!==edit||!this.same(edit.scope))return;
    }
    const result=await this.run(attachments?kind+'.files':kind,edit.item,edit.scope,{text,editing:true,turn,...(attachments?{attachments}:{})});
    if(result && this.same(edit.scope))this.close();
    else if(this.editing===edit)this.status.textContent='Нет подтверждения. Текст оставлен в редакторе; проверьте очередь перед повтором.';
  }
  async dismiss() {
    const edit=this.editing;if(!edit || this.pending)return;
    if((this.queueFiles.length||this.text.value!==edit.item.text) && !confirm('Отменить изменения? Исходный запрос и вложения останутся в очереди.'))return;
    const c=this.context();
    if(this.uncertain || !this.same(edit.scope) || !c.connected || !c.online || c.stale) {
      if(confirm('Нет подтверждения от компьютера. Закрыть редактор? Запрос может остаться на доработке — его можно открыть из очереди снова.'))this.close();
      return;
    }
    this.status.textContent='Возвращаю запрос в очередь…';
    const result=await this.run('queue.release',edit.item,edit.scope);
    if(result)this.close();else {this.uncertain=true;this.status.textContent='Нет подтверждения. При следующем закрытии запрос может остаться на доработке.';}
  }
  render(queue) {
    this.queue=queue;const {el,button,root}=this,c=this.context();root.replaceChildren();this.update();
    if(c.stale)return;
    const control=(label,action,disabled)=>{const b=button(label,action);b.disabled=!!disabled;return b;};
    const unavailable=!c.connected || !c.online || c.busy || this.pending;
    if(queue?.items?.length && !queue.pausedReason && queue.armed)root.append(control('Приостановить очередь',()=>void this.command('queue.pause',{}),unavailable));
    if(queue?.items?.length && !c.capable)root.append(el('p','queue-help','Действия с запросами требуют Enki 2.0.320 или новее на компьютере.'));
    for(const [index,item] of (queue?.items || []).entries()) {
      const card=el('section','queue-item'),actions=el('div','queue-item-actions'),allowed=queueAllowed(c,item);
      card.dataset.queueId=item.id;card.setAttribute('aria-label',`Задание в очереди ${index+1}`);
      const heading=el('div','queue-item-head'),summary=el('p','queue-text',item.text);summary.title=item.text;
      heading.append(el('div','queue-item-state',item.state==='sending'?'Отправляется…':item.state==='uncertain'?'Отправка не подтверждена':item.held?'На доработке':'В очереди'),summary);card.append(heading);
      if(item.attachments?.length)card.append(el('p','queue-help','Вложения: '+item.attachments.map(f=>f.name).join(', ')));
      if(item.error)card.append(el('p','tool-error',item.error));
      actions.append(control('Скорректировать сейчас',()=>void this.run('queue.steer',item,c,{turn:c.turn}),!allowed.steer || this.pending));
      actions.append(control(item.held?'Продолжить доработку':'Вернуть на доработку',()=>void this.open(item,c),!allowed.edit || this.pending));
      actions.append(control('Удалить',()=>{if(confirm('Удалить этот запрос из очереди?'+(item.state==='uncertain'?' Доставка не подтверждена — проверьте историю.':'')))void this.run('queue.remove',item,c);},!allowed.remove || this.pending));
      card.append(actions);root.append(card);
    }
    for(const item of queue?.corrections || [])root.append(el('div','queue-item',`Уточнение: ${item.text} · ${item.state}`));
    if(queue?.pausedReason || (queue?.items?.length && queue.armed===false))root.append(control('Возобновить очередь',()=>void this.command('queue.resume',{model:this.model()}),unavailable));
  }
}
