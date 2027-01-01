import {$,state,button,el} from './remote-core.js';
import {voices,options,saveSpeech,readLexicon,saveLexicon,subscribeSpeech,speechStatus,speak,stopSpeech} from './remote-speech.js';
import {WebDictation} from './remote-dictation.js';

export function mobileSpeech(copyText){
  const bar=$('speech-bar'),engine=$('tts-engine'),voice=$('tts-voice'),rate=$('tts-rate'),preview=$('tts-preview'),notice=$('tts-notice');
  const fill=()=>voice.replaceChildren(...Object.entries(voices[engine.value]).map(([id,name])=>new Option(name,id)));
  const config=options();engine.value=config.engine;fill();voice.value=config.voice;
  rate.replaceChildren(...[75,90,100,110,125,150].map(n=>new Option(n+'%',n)));rate.value=String(config.rate);
  function save(){stopSpeech();try{saveSpeech({engine:engine.value,voice:voice.value,rate:Number(rate.value)});notice.textContent='Сохранено на этом устройстве';}catch{notice.textContent='Не удалось сохранить настройки';}}
  engine.onchange=()=>{fill();save();};voice.onchange=rate.onchange=save;
  $('tts-words').value=readLexicon();$('tts-save').onclick=()=>{try{saveLexicon($('tts-words').value);notice.textContent='Словарь сохранён';}catch(e){notice.textContent=e.message;}};
  preview.onclick=()=>speechStatus()?.id==='preview'&&!speechStatus()?.error?stopSpeech():speak('preview','Привет! Это Enki. Как звучит мой голос?');
  $('settings-dialog').addEventListener('close',()=>{if(speechStatus()?.id==='preview')stopSpeech();});
  bar.querySelector('button').onclick=stopSpeech;
  subscribeSpeech(()=>{
    const s=speechStatus();bar.hidden=!s||s.id==='preview';
    bar.firstElementChild.textContent=s?.error||(s?.phase==='loading'?'Подготовка речи…':'Озвучивание');
    bar.lastElementChild.textContent=s?.error?'Закрыть':'Стоп';
    preview.textContent=s?.id==='preview'&&!s.error?'Остановить':'Послушать пример';
    if(s?.id==='preview')notice.textContent=s.error||'';
  });
  window.addEventListener('enki-field-recording',stopSpeech);window.addEventListener('pagehide',stopSpeech);
  const menu=el('div','field-tools selection-menu');menu.hidden=true;document.body.append(menu);
  let text='';menu.append(button('Копировать',async()=>{try{await copyText(text);menu.hidden=true;}catch{notice.textContent='Не удалось скопировать';}}),button('Озвучить',()=>{void speak('selection',text);menu.hidden=true;}));
  menu.onmousedown=e=>e.preventDefault();
  document.addEventListener('selectionchange',()=>{const s=getSelection();const root=$('messages');if(!s?.rangeCount||s.isCollapsed||!root.contains(s.anchorNode)||!root.contains(s.focusNode)){menu.hidden=true;return;}text=s.toString().trim();menu.hidden=!text;});
  return ()=>{stopSpeech();menu.hidden=true;text='';};
}
export const readAnswer=(key,text)=>button('🔊 Озвучить',()=>void speak(key,text));
let recording=null;
export function fieldBusy(){return !!recording;}
export function fieldTools(input,{files,scope=()=>state.selection}={}) {
  const bar=el('div','field-tools'),status=el('small','muted'),panel=el('div','field-preview'),preview=el('div');
  const feedback=message=>{status.textContent=message;};
  const mic=button('🎙 Диктовать',()=>{});
  mic.setAttribute('aria-label','Надиктовать в поле');
  bar.append(mic);panel.append(preview);
  if(input.closest('label'))input.closest('label').after(bar,panel,status);else input.after(bar,panel,status);
  if(input.tagName==='INPUT'){
    bar.hidden=true;
    input.addEventListener('focus',()=>{bar.hidden=false;});
    input.addEventListener('blur',()=>{setTimeout(()=>{if(!bar.contains(document.activeElement)&&!recording&&document.activeElement!==input)bar.hidden=true;},250);});
  }
  const dialog=input.closest('dialog');let revision=0;
  const key=()=>input.isConnected && (!dialog||dialog.open)?JSON.stringify([scope(),revision]):null;
  function put(token,text){
    if(!token||key()!==token)throw Error('Поле изменилось. Текст не вставлен.');
    if(input.maxLength>=0&&text.length>input.maxLength)throw Error(`В поле допускается до ${input.maxLength} символов.`);
    input.value=text;input.dispatchEvent(new Event('input',{bubbles:true}));
  }
  const speech=new WebDictation({button:mic,panel,preview,path:el('span'),status,getScope:key,getDraft:()=>input.value,saveDraft:put,
    notify:feedback,onBusy:busy=>{recording=busy?speech:null;if(busy)window.dispatchEvent(new Event('enki-field-recording'));}});
  mic.addEventListener('click',e=>{if(state.dictationPending||state.recorder||recording&&recording!==speech){e.stopImmediatePropagation();feedback('Сначала завершите другую запись.');}},true);
  function cancel(){revision++;if(speech.active)speech.finish(speech.active);}
  dialog?.addEventListener('close',cancel);
  input.addEventListener('enki-reset',cancel);
  const list=el('div','field-files');status.after(list);
  const show=()=>{list.replaceChildren();for(const file of files||[]){const remove=button(file.name+' ×',()=>{files.splice(files.indexOf(file),1);show();});remove.setAttribute('aria-label','Убрать '+file.name);list.append(remove);}};
  input.addEventListener('enki-files',show);
  async function add(items){
    const token=key();if(!token)return;
    try {
      if(files){
        if(files.length+items.length>6 || items.some(f=>f.size>20*1024*1024))throw Error('До 6 файлов, не более 20 МБ каждый.');
        files.push(...items);show();feedback('Вложения готовы. Нажмите ×, чтобы убрать.');
      } else {
        const file=items[0];if(!file)return;
        if(file.size>400000)throw Error('Слишком большой текстовый файл.');
        const text=new TextDecoder('utf-8',{fatal:true}).decode(await file.arrayBuffer());
        if(text.includes('\0'))throw Error('Нужен текстовый файл UTF-8.');
        put(token,[input.value,text].filter(Boolean).join(input.tagName==='TEXTAREA'?'\n':' '));feedback('Текст вставлен.');
      }
    }catch(e){feedback(e.message);}
  }
  function picker(title,accept,camera=false){
    const pick=el('input');pick.type='file';pick.hidden=true;pick.accept=accept;pick.multiple=!!files&&!camera;
    if(camera)pick.setAttribute('capture','environment');
    pick.onchange=()=>{void add([...pick.files]);pick.value='';};
    bar.append(button(title,()=>pick.click()),pick);
  }
  if(files){picker('Файл',$('file-input').accept);picker('Фото','image/*',true);
    input.addEventListener('paste',e=>{if(e.clipboardData?.files.length){e.preventDefault();e.stopPropagation();void add([...e.clipboardData.files]);}});
  }else picker('Текст из файла','text/*,.md,.csv,.json,.log');
  return cancel;
}

export function limits({api,model}){
  const root=$('remote-limits'),dialog=$('context-dialog');let controller,timer;
  function clear(){controller?.abort();clearInterval(timer);root.replaceChildren();}
  dialog.addEventListener('close',clear);
  const providers={'hub-grok':'Grok','kz-codex':'Codex',deepseek:'DeepSeek','kimi-coding':'Kimi'};
  return async function show(){
    clear();const ref=model(),device=state.deviceId,session=state.sessionId;
    if(!ref || !Object.hasOwn(providers,ref.providerID))return;
    const body=el('div'),reload=button('Обновить',show),head=el('div','field-tools');head.append(el('strong','',providers[ref.providerID]),reload);root.append(head,body);
    if(!state.overview?.capabilities?.providerUsage){body.textContent='Чтобы увидеть лимиты, обновите Enki на компьютере.';return;}
    controller=new AbortController();const signal=controller.signal, id=crypto.randomUUID();
    const valid=()=>!signal.aborted&&dialog.open&&device===state.deviceId&&session===state.sessionId&&JSON.stringify(ref)===JSON.stringify(model());
    const timeout=setTimeout(()=>{if(valid()){body.textContent='Нет ответа от компьютера.';reload.disabled=false;controller.abort();}},18000);
    try{
      reload.disabled=true;body.textContent='Запрашиваю данные…';
      if(!state.connected||!session)throw Error();
      const sent=await api('command',{id,device,session,kind:'provider.usage',payload:{model:ref}},signal);if(sent.id!==id)throw Error();
      while(valid()){
        await new Promise(r=>setTimeout(r,650));if(!valid())return;
        const ack=await api('command?id='+encodeURIComponent(id),undefined,signal);if(!valid())return;
        if(ack.state==='error')throw Error();if(ack.state!=='done')continue;
        const data=ack.result;
        const render=()=>{
          if(!valid()){clear();return;}body.replaceChildren();
          for(const row of data.balance?.entries||[])body.append(el('p','',`Баланс: ${row.total} ${row.currency} · Пополнения: ${row.toppedUp} · Бонусы: ${row.granted}`));
          for(const [name,key] of [['5 часов','limit5h'],['Неделя','limit7d'],['Месяц · код','monthCode'],['Месяц','monthTotal']]){
            const q=data[key];if(!q)continue;
            const at=Date.parse(q.resetAt),minutes=Math.ceil((at-Date.now())/60000);
            const row=el('p');row.append(el('strong','',`${name} · ${minutes<=0?'срок сброса прошёл':`осталось ${Math.round((1-q.usedRatio)*1000)/10}%`}`));
            if(minutes>0){const days=Math.floor(minutes/1440),hours=Math.floor(minutes/60)%24;row.append(el('div','muted',`Сброс ${new Date(at).toLocaleString('ru-RU',{day:'numeric',month:'short',hour:'2-digit',minute:'2-digit'})} · через ${days?days+' д ':''}${hours} ч ${minutes%60} мин`));}
            body.append(row);
          }
          if(!body.childElementCount)body.textContent='Нет данных о лимитах.';
        };render();timer=setInterval(render,30000);return;
      }
    }catch{if(valid())body.textContent='Не удалось получить данные провайдера.';}
    finally{clearTimeout(timeout);reload.disabled=false;}
  };
}
