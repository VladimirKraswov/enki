/* Local, opt-in feedback. No push registration, permissions or model calls. */
const KEY='enki.remote.signals.v1';
export class SignalEvents {
  reset(){this.scope=null;this.seen=new Set();this.watermark=0;}
  constructor(){this.reset();}
  observe({device,session,detail,fresh}) {
    if(!fresh || !device || !session || !detail || (!detail.messages?.length && detail.historyError)){this.reset();return null;}
    const scope=JSON.stringify([device,session]),initial=this.scope!==scope;
    if(initial){this.reset();this.scope=scope;}
    const found=[];let watermark=this.watermark;
    const add=(key,kind,recent=true)=>{if(!this.seen.has(key)){this.seen.add(key);if(recent)found.push(kind);}};
    for(const [kind,requests] of [['question',detail.questions],['permission',detail.permissions]])
      for(const request of requests || [])if(request.id)add(kind+':'+request.id,'attention');
    for(const message of detail.messages || []) {
      const info=message.info || {},created=Number(info.time?.created) || 0;
      watermark=Math.max(watermark,created);
      if(info.role!=='assistant' || !info.id || info.summary)continue;
      if(info.error && !['MessageAbortedError','AbortError'].includes(info.error.name))add('error:'+info.id,'error',created>=this.watermark);
      else if(!info.error && info.finish==='stop' && info.time?.completed)add('complete:'+info.id,'complete',created>=this.watermark);
    }
    this.watermark=watermark;
    while(this.seen.size>512)this.seen.delete(this.seen.values().next().value);
    if(initial)return null;
    return ['attention','error','complete'].find(kind=>found.includes(kind)) || null;
  }
}
export function playTone(context,kind) {
  const notes=kind==='error'?[240,200]:kind==='attention'?[740,740,740]:[523,784],nodes=[];
  notes.forEach((frequency,index)=>{
    const start=context.currentTime+index*.14,osc=context.createOscillator(),gain=context.createGain();
    osc.type='sine';osc.frequency.value=frequency;
    gain.gain.setValueAtTime(.0001,start);gain.gain.linearRampToValueAtTime(.07,start+.012);gain.gain.exponentialRampToValueAtTime(.0001,start+.11);
    osc.connect(gain);gain.connect(context.destination);nodes.push([osc,gain]);
    osc.onended=()=>{osc.disconnect();gain.disconnect();};osc.start(start);osc.stop(start+.12);
  });
  return ()=>{for(const [osc,gain] of nodes){try{osc.stop();osc.disconnect();gain.disconnect();}catch{}}};
}
export class SignalPlayer {
  constructor({storage=globalThis.localStorage,Audio=globalThis.AudioContext || globalThis.webkitAudioContext,nav=globalThis.navigator,quiet=()=>false,now=()=>Date.now()}={}) {
    Object.assign(this,{storage,Audio,nav,quiet,now});this.context=null;this.last=-Infinity;this.issue='';this.storageIssue='';this.onChange=()=>{};
    let value;try{value=JSON.parse(storage.getItem(KEY) || '{}');}catch{}
    this.prefs={sound:value?.sound===true,vibration:value?.vibration===true};
  }
  async unlock() {
    if(!this.prefs.sound || !this.Audio)return false;
    try {
      if(!this.context || this.context.state==='closed') {
        this.context=new this.Audio();this.context.onstatechange=()=>this.onChange();
      }
      if(this.context.state!=='running')await this.context.resume();
      const ready=this.context.state==='running';this.issue=ready?'':'Звук заблокирован браузером. Нажмите «Проверить».';this.onChange();return ready;
    }catch{this.issue='Не удалось включить звук в этом браузере.';this.onChange();return false;}
  }
  async set(name,value) {
    if(!['sound','vibration'].includes(name))return;
    this.prefs[name]=!!value;this.issue='';this.storageIssue='';
    try{this.storage.setItem(KEY,JSON.stringify(this.prefs));}catch{this.storageIssue='Настройки действуют сейчас, но браузер не сохранил их.';}
    if(name==='sound') {
      if(value)await this.unlock();
      else if(this.context){this.silence();const old=this.context;this.context=null;try{await old.close();}catch{}}
    }
    this.onChange();
  }
  silence(reset=false){this.stopTone?.();this.stopTone=null;if(reset){this.last=-Infinity;this.lastKind=null;}}
  emit(kind,test=false) {
    if(this.quiet())return false;
    const now=this.now(),priority={complete:1,error:2,attention:3};
    // A new request for the owner's attention must not be swallowed by a
    // completion sound just before it; weaker bursts can be coalesced.
    if(!test && now-this.last<1500 && (priority[kind] || 0)<=(priority[this.lastKind] || 0))return false;
    let played=false;
    if(this.prefs.sound) {
      if(this.context?.state==='running') {try{this.silence();this.stopTone=playTone(this.context,kind);played=true;}catch{this.issue='Не удалось воспроизвести звуковой сигнал.';}}
      else this.issue='Для звука нажмите «Проверить». В фоне браузер может приостановить аудио.';
    }
    if(this.prefs.vibration && typeof this.nav?.vibrate==='function') {
      try{const ok=this.nav.vibrate(kind==='error'?[100,40,100]:kind==='attention'?[60,60,60]:[30,40,30]);played=ok || played;if(!ok)this.issue='Браузер или ОС не разрешили вибрацию.';}catch{this.issue='Вибрация недоступна в этом браузере.';}
    }
    if(played){this.last=now;this.lastKind=kind;}this.onChange();return played;
  }
  async test(){if(this.quiet())return false;if(this.prefs.sound)await this.unlock();return this.emit('complete',true);}
  hint() {
    const messages=[];
    if(!this.Audio)messages.push('Звук недоступен в этом браузере.');
    if(typeof this.nav?.vibrate!=='function')messages.push('Вибрация недоступна в этом браузере.');
    if(this.quiet())messages.push('Во время диктовки сигналы отключены.');
    if(this.prefs.sound && this.context?.state!=='running')messages.push('Для включения звука нажмите «Проверить».');
    if(this.issue)messages.push(this.issue);
    if(this.storageIssue)messages.push(this.storageIssue);
    return messages.join(' ') || (this.prefs.sound || this.prefs.vibration?'Сигналы включены для открытого чата.':'Сигналы выключены.');
  }
}
