const normal=value=>String(value || '').replace(/\\/g,'/').replace(/\/+$/,'');
const compare=value=>/^(?:[a-z]:\/|\/\/)/i.test(value)?value.toLowerCase():value;
export function isProjectless(directory,overview) {
  const value=normal(directory),key=compare(value);
  if((overview?.chatRoots || []).some(root=>key.startsWith(compare(normal(root))+'/')))return true;
  // Compatibility for older Runtime snapshots, only known app-owned layouts:
  // a UUID-named real project elsewhere is NOT a reason to hide it.
  return /\/(?:\.local\/share\/enki|Library\/Application Support\/(?:Enki|dev\.local\.opencodedesktop)|AppData\/(?:Roaming|Local)\/(?:Enki|dev\.local\.opencodedesktop))\/(?:runtime\/)?(?:workspaces\/)?chats\/[A-Za-z0-9-]{12,80}(?:\/|$)/i.test(value);
}
export function projectDirectories(overview) {return [...new Set(overview?.projects || [])].filter(dir=>!isProjectless(dir,overview));}
export function projectName(directory,overview) {return isProjectless(directory,overview)?'Вне проекта':normal(directory).split('/').at(-1) || directory;}
export function projectTarget(mode,directory,name) {
  if(mode==='outside')return {projectless:true};
  if(mode==='new'){if(!name?.trim())throw Error('Введите название нового проекта.');return {projectName:name.trim()};}
  if(mode!=='project' || !directory)throw Error('Выберите проект.');
  return {directory};
}
export class ProjectForms {
  constructor({$,state,currentSession,selectModel,fillModels,api,command,toast,onCreated,onMoved,firstFiles=[],prepareRemoteFiles}) {
    Object.assign(this,{firstFiles,prepareRemoteFiles});
    Object.assign(this,{$,state,currentSession,selectModel,fillModels,api,command,toast,onCreated,onMoved});
    $('new-device').addEventListener('change',()=>this.updateNew());$('new-mode').addEventListener('change',()=>this.updateNew());
    $('move-mode').addEventListener('change',()=>this.updateMove());
    $('new-form').addEventListener('submit',event=>{event.preventDefault();void this.create();});
    $('move-form').addEventListener('submit',event=>{event.preventDefault();void this.move();});
  }
  overview(){return this.state.devices.find(d=>d.id===this.$('new-device').value)?.overview;}
  targets(prefix,overview,current) {
    const $=this.$,select=$(prefix+'-project'),previous=select.value;select.replaceChildren();
    for(const dir of projectDirectories(overview)){const option=new Option(projectName(dir,overview),dir);option.title=dir;select.append(option);}
    if([...select.options].some(o=>o.value===(previous || current)))select.value=previous || current;
    const mode=$(prefix+'-mode');
    mode.querySelector('[value=outside]').disabled=!overview?.capabilities?.projectlessChat;
    mode.querySelector('[value=new]').disabled=!overview?.capabilities?.createProject;
    mode.querySelector('[value=project]').disabled=!select.options.length;
    if(mode.selectedOptions[0]?.disabled)mode.value=select.options.length?'project':overview?.capabilities?.createProject?'new':'outside';
    $(prefix+'-project-field').hidden=mode.value!=='project';$(prefix+'-name-field').hidden=mode.value!=='new';
  }
  openNew(mode) {
    const {$,state}=this;if($('new-form').dataset.pending){$('new-dialog').showModal();return;}
    const devices=$('new-device');devices.replaceChildren();
    for(const device of state.devices.filter(d=>d.online))devices.append(new Option(device.name || 'Enki',device.id));
    if([...devices.options].some(o=>o.value===state.deviceId))devices.value=state.deviceId;
    const current=this.$('project-filter').value || this.currentSession()?.directory;
    $('new-mode').value=mode || (current && current!=='@outside' && !isProjectless(current,this.overview())?'project':'outside');
    $('new-project-name').value='';$('new-status').textContent='';$('new-first').open=!!$('new-prompt').value.trim();this.updateNew();$('new-dialog').showModal();$('new-form').querySelector('.project-form-fields').scrollTop=0;
  }
  updateNew() {
    const $=this.$,overview=this.overview();this.targets('new',overview,$('project-filter').value || this.currentSession()?.directory);
    this.fillModels($('new-model'),overview,$('new-model').value);
    $('new-submit').textContent=$('new-mode').value==='new'?'Создать проект и чат':'Создать чат';
    $('new-help').textContent=({'outside':'Отдельный чат с собственной рабочей папкой.','project':'Чат в выбранном проекте.','new':'Создаст папку в enki-projects и первый чат на выбранном компьютере.'}[$('new-mode').value] || '')+(!overview?.capabilities?.projectlessChat?' Для чата вне проекта обновите Enki до 2.0.322.':'');
  }
  async wait(id,signal) {
    const deadline=Date.now()+30000;
    while(Date.now()<deadline){
      await new Promise(resolve=>setTimeout(resolve,600));
      const ack=await this.api('command?id='+encodeURIComponent(id),undefined,signal);
      if(ack.state==='done')return ack.result;
      if(ack.state==='error')throw Error(ack.result?.error || 'Компьютер отклонил действие.');
    }
    throw Error('Нет подтверждения. Проверьте список чатов перед повтором.');
  }
  async create() {
    const {$,state}=this,form=$('new-form');if(form.dataset.pending)return;
    let target;try{target=projectTarget($('new-mode').value,$('new-project').value,$('new-project-name').value);}catch(error){$('new-status').textContent=error.message;return;}
    const device=$('new-device').value,model=this.selectModel($('new-model')),prompt=$('new-prompt').value.trim(),selection=state.selection;
    if(this.firstFiles.length&&!this.overview()?.capabilities?.firstFiles){$('new-status').textContent='Обновите Enki на выбранном компьютере для отправки вложений.';return;}
    if(!device || (prompt||this.firstFiles.length) && !model){$('new-status').textContent='Выберите компьютер и модель для первого сообщения.';return;}
    const id=crypto.randomUUID();form.dataset.pending=id;
    for(const input of form.elements)input.disabled=true;
    $('new-status').textContent='Жду подтверждения от компьютера…';
    try {
      const attachments=this.firstFiles.length?await this.prepareRemoteFiles(this.firstFiles,model,this.overview()):[];
      if(!$('new-dialog').open||device!==$('new-device').value||selection!==state.selection)return;
      const signal=AbortSignal.timeout(32000),created=await this.api('command',{id,device,session:null,kind:'session.create',payload:{...target,model,prompt,...(attachments.length?{attachments}:{})}},signal);
      this.firstFiles.length=0;$('new-prompt').dispatchEvent(new Event('enki-files'));
      if(created.id!==id)throw Error('Не совпала квитанция Hub.');
      const result=await this.wait(id,signal);
      if(!result?.session?.id)throw Error('Компьютер не подтвердил создание чата.');
      if(selection===state.selection && $('new-dialog').open){$('new-dialog').close();await this.onCreated(result.session,device,selection);}
      $('new-prompt').value='';this.toast(target.projectName?'Проект и первый чат созданы.':'Чат создан.');
    }catch(error){$('new-status').textContent=(error.name==='TimeoutError'?'Нет подтверждения.':error.message)+' Проверьте список чатов перед повтором.';}
    finally {delete form.dataset.pending;for(const input of form.elements)input.disabled=false;this.updateNew();}
  }
  openMove() {
    const {$,state}=this,session=this.currentSession();
    if(!session || !state.overview?.capabilities?.moveSession)return this.toast('Для переноса обновите Enki на компьютере до 2.0.322.',true);
    this.moving={device:state.deviceId,id:session.id,directory:session.directory,selection:state.selection};
    $('move-mode').value=isProjectless(session.directory,state.overview)?'project':'outside';$('move-project-name').value='';$('move-status').textContent='';
    this.updateMove();$('move-dialog').showModal();$('move-form').querySelector('.project-form-fields').scrollTop=0;
  }
  updateMove(){this.targets('move',this.state.overview,this.currentSession()?.directory);}
  async move() {
    const {$,state}=this,scope=this.moving,form=$('move-form');
    if(!scope || form.dataset.pending || scope.selection!==state.selection || scope.device!==state.deviceId || scope.id!==state.sessionId)return;
    let target;try{target=projectTarget($('move-mode').value,$('move-project').value,$('move-project-name').value);}catch(error){$('move-status').textContent=error.message;return;}
    form.dataset.pending='true';for(const input of form.elements)input.disabled=true;$('move-status').textContent='Переношу чат, не меняя его идентификатор…';
    try {
      const ack=await this.command('session.move',{...target,from:scope.directory},scope.id);
      if(!ack?.result?.session)throw Error('Нет подтверждения переноса. Проверьте проекты и чат перед повтором.');
      if(scope.selection===state.selection && scope.device===state.deviceId && scope.id===state.sessionId){$('move-dialog').close();await this.onMoved(ack.result.session,scope);}
    }catch(error){$('move-status').textContent=error.message;}
    finally{delete form.dataset.pending;for(const input of form.elements)input.disabled=false;this.updateMove();}
  }
}
