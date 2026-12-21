export function timeInput(at) {
  if(!Number.isFinite(at))return '';
  const d=new Date(at),pad=n=>String(n).padStart(2,'0');
  return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
export function schedulePatch(task,values,now=Date.now()) {
  const patch={},title=values.title.trim(),prompt=values.prompt,minutes=Number(values.minutes);
  if(!title || title.length>120 || !prompt.trim() || prompt.length>20000)throw Error('Введите название и правила таймера (до 20 000 символов).');
  if(!Number.isInteger(minutes) || minutes<1 || minutes>10080)throw Error('Интервал: от 1 минуты до 7 дней.');
  if(!['once','repeat'].includes(values.mode))throw Error('Выберите режим таймера.');
  for(const [key,value] of Object.entries({title,prompt,minutes,mode:values.mode}))if(value!==task[key])patch[key]=value;
  if(values.at!==timeInput(task.runAt)){
    const at=values.at?new Date(values.at).getTime():null;
    if(at!==null && (!Number.isFinite(at) || timeInput(at)!==values.at || at<=now || at>now+10080*60000))throw Error('Выберите будущее местное время в пределах 7 дней.');
    patch.runAt=at;
  }
  return patch;
}
export function scheduleState(t) {
  if(t.state==='dispatching')return 'Отправляется';
  if(!t.enabled)return t.state==='sent'?'Сработал':t.state==='error'?'На паузе · ошибка':'На паузе';
  return ({waiting:'Ждёт свободного чата',error:'Ошибка',sent:'Запланирован',ready:'Запланирован'})[t.state] || 'Запланирован';
}
export class ScheduleUI {
  constructor({$,context,command,apply,el,button}) {
    Object.assign(this,{$,context,command,apply,el,button});
    this.dialog=$('schedules-dialog');this.status=$('schedules-status');this.list=$('schedules-list');this.form=$('schedule-form');this.items=[];
    $('schedule-trigger').addEventListener('click',()=>this.open());
    $('schedules-close').addEventListener('click',()=>this.dismiss());
    $('schedule-cancel').addEventListener('click',()=>this.back());
    this.form.addEventListener('submit',event=>{event.preventDefault();void this.save();});
    this.dialog.addEventListener('cancel',event=>{event.preventDefault();this.dismiss();});
    this.dialog.addEventListener('click',event=>{if(event.target===this.dialog)this.dismiss();});
  }
  same(scope){const c=this.context();return c.device===scope.device && c.session===scope.session && c.selection===scope.selection;}
  available(){const c=this.context();return c.connected && c.online && !c.stale && c.capable;}
  values(){return {title:this.$('schedule-title').value,prompt:this.$('schedule-prompt').value,minutes:this.$('schedule-minutes').value,mode:this.$('schedule-mode').value,at:this.$('schedule-at').value};}
  dirty(){return this.editing && JSON.stringify(this.values())!==this.initial;}
  back(){if(this.pending || this.dirty() && !confirm('Отменить изменения таймера?'))return;this.editing=null;this.form.hidden=true;this.list.hidden=false;this.status.textContent='';this.render(this.items);}
  dismiss(){if(this.pending || this.dirty() && !confirm('Закрыть без сохранения изменений таймера?'))return;this.close();}
  close(){this.editing=null;this.form.reset();this.form.hidden=true;this.list.hidden=false;if(this.dialog.open)this.dialog.close();this.$('schedule-trigger').setAttribute('aria-expanded','false');}
  open(){if(!this.items.length || !this.available())return;this.scope=this.context();this.status.textContent='';this.dialog.showModal();this.$('schedule-trigger').setAttribute('aria-expanded','true');this.render(this.items);}
  async run(kind,item,extra={}) {
    const scope=this.scope;if(this.pending || !this.same(scope) || !this.available())return null;
    this.pending=true;this.render(this.items);this.status.textContent=kind==='schedule.read'?'Загружаю правила…':'Жду подтверждения компьютера…';
    try {
      const ack=await this.command(kind,{id:item.id,expected:item.revision,...extra},scope.session);
      if(!this.same(scope))return null;
      const result=ack?.result;
      if(!result){this.status.textContent='Нет подтверждения. Проверьте таймер перед повтором; несохранённые правила оставлены здесь.';return null;}
      if(result.summary || result.removed)this.apply(result);
      this.status.textContent='';return result;
    }catch(error){if(this.same(scope))this.status.textContent=error.message || 'Не удалось изменить таймер.';return null;}
    finally {this.pending=false;if(this.same(scope))this.render(this.items);}
  }
  async edit(item){
    const result=await this.run('schedule.read',item);if(!result?.task)return;
    this.editing=result.task;const t=result.task;
    this.$('schedule-title').value=t.title;this.$('schedule-prompt').value=t.prompt;this.$('schedule-minutes').value=t.minutes;this.$('schedule-mode').value=t.mode;this.$('schedule-at').value=timeInput(t.runAt);
    this.$('schedule-timezone').textContent='Местное время: '+Intl.DateTimeFormat().resolvedOptions().timeZone+'. Пустая дата — запуск через указанный интервал. Изменение времени отсчитывает интервал заново, но не включает таймер на паузе.';
    this.$('schedule-exact').open=Number.isFinite(t.runAt);
    this.initial=JSON.stringify(this.values());this.list.hidden=true;this.form.hidden=false;this.form.querySelector('.project-form-fields').scrollTop=0;this.render(this.items);this.$('schedule-title').focus();
  }
  async save(){
    if(!this.editing || this.pending)return;
    let patch;try{patch=schedulePatch(this.editing,this.values());}catch(error){this.status.textContent=error.message;return;}
    if(!Object.keys(patch).length){this.initial=JSON.stringify(this.values());this.back();return;}
    const result=await this.run('schedule.update',this.editing,{patch});
    if(result){this.initial=JSON.stringify(this.values());this.back();}
  }
  render(items=[]) {
    this.items=items;const trigger=this.$('schedule-trigger'),c=this.context();
    trigger.hidden=!c.session || !items.length;trigger.disabled=!this.available();trigger.dataset.paused=String(items.length>0 && items.every(t=>!t.enabled));trigger.setAttribute('aria-label',`Таймеры чата: ${items.length}`);
    trigger.title=this.available()?`Таймеры чата: ${items.length}`:'Нет свежих данных таймеров. Для управления нужен Enki 2.0.323.';
    if(this.dialog.open && !this.same(this.scope)){this.close();return;}
    const current=this.editing && items.find(t=>t.id===this.editing.id),invalid=current?.directoryMismatch;
    const changed=this.editing && current?.revision!==this.editing.revision;
    const blocked=!!this.pending || !this.available();
    if(this.dialog.open && !this.pending){
      const notice=!this.available()?'Нет свежих данных компьютера. Правки не отправлены.':changed?'Таймер изменён или удалён на компьютере. Откройте его заново; ваши правки пока оставлены в форме.':invalid?'Папка таймера больше не совпадает с папкой чата. Правила доступны для чтения; таймер можно удалить.':'';
      if(notice || this.status.textContent===this.notice)this.status.textContent=notice;this.notice=notice;
    }
    for(const node of this.form.elements){
      node.disabled=blocked || (node.id==='schedule-save' && (changed || invalid)) || (node.tagName==='SELECT' && invalid);
      if(node.matches('input,textarea'))node.readOnly=!!invalid;
    }
    this.$('schedule-cancel').disabled=!!this.pending;this.$('schedules-close').disabled=!!this.pending;
    if(this.editing)return;
    this.list.replaceChildren();const {el,button}=this;
    if(!items.length)this.list.append(el('p','schedule-info','В этом чате больше нет таймеров.'));
    for(const item of items){
      const card=el('section','schedule-card'),actions=el('div','schedule-actions');card.dataset.scheduleId=item.id;
      card.append(el('h3','',item.title),el('p','schedule-info',`${scheduleState(item)} · ${item.mode==='repeat'?'Повтор каждые '+item.minutes+' мин':'Один раз'}`));
      const at=item.enabled?item.nextAt:item.lastAt;
      if(at)card.append(el('p','schedule-info',(item.enabled?'Следующий запуск: ':'Последний запуск: ')+new Date(at).toLocaleString('ru-RU')));
      if(item.directoryMismatch)card.append(el('p','tool-error','Папка таймера не совпадает с папкой чата. Доступны просмотр правил и удаление.'));
      if(item.detail)card.append(el('p','tool-error',item.detail));
      for(const [label,action] of [[item.directoryMismatch?'Правила':'Изменить',()=>void this.edit(item)],[item.enabled?'Приостановить':'Возобновить',()=>{if(!item.enabled && item.state==='error' && !confirm('Проверьте историю чата перед повтором: предыдущая отправка могла не подтвердиться. Возобновить таймер?'))return;void this.run('schedule.toggle',item,{enabled:!item.enabled});}],['Удалить',()=>{if(confirm(`Удалить таймер «${item.title}»? История чата сохранится. Уже начатый ответ агента не отменяется.`))void this.run('schedule.remove',item);}]] ){
        const b=button(label,action);b.disabled=blocked || item.state==='dispatching' || (item.directoryMismatch && !['Правила','Удалить'].includes(label));if(label==='Удалить')b.className='schedule-delete';actions.append(b);
      }
      card.append(actions);this.list.append(card);
    }
  }
}
