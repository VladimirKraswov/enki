/* Web-only microphone UI. One authoritative MediaRecorder; PCM tap is preview only. */
export function wavePath(samples, reduced = false) {
  let peak = 0; for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
  if (peak < .002 || reduced) return 'M0 12 L320 12';
  const points = 64, width = Math.max(1, Math.floor(samples.length / points));
  let path = '';
  for (let i = 0; i < points; i++) {
    let sum = 0; for (let j = 0; j < width; j++) sum += samples[i * width + j] || 0;
    const y = 12 - Math.max(-10, Math.min(10, sum / width * 95));
    path += `${i ? ' L' : 'M'}${(i * 320 / (points - 1)).toFixed(1)} ${y.toFixed(1)}`;
  }
  return path;
}
export function pcmWave(samples) {
  const bytes = new ArrayBuffer(44 + samples.length * 2), data = new DataView(bytes);
  const text = (at, value) => [...value].forEach((char, i) => data.setUint8(at + i, char.charCodeAt(0)));
  text(0,'RIFF'); data.setUint32(4,36 + samples.length * 2,true); text(8,'WAVE'); text(12,'fmt ');
  data.setUint32(16,16,true); data.setUint16(20,1,true); data.setUint16(22,1,true); data.setUint32(24,16000,true); data.setUint32(28,32000,true); data.setUint16(32,2,true); data.setUint16(34,16,true); text(36,'data'); data.setUint32(40,samples.length * 2,true);
  samples.forEach((sample,i)=>data.setInt16(44+i*2,Math.round(Math.max(-1,Math.min(1,sample))*32767),true));
  return new Blob([bytes],{type:'audio/wav'});
}
export function mergePreview(previous, next) {
  const words = text => [...text.matchAll(/[\p{L}\p{N}]+/gu)];
  const a = words(previous), b = words(next), anchors = new Set();
  for(let j=0;j<=2;j++) for(let i=0;i<=Math.min(a.length-3,100);i++) {
    if(b.length-j>=3 && [0,1,2].every(k=>a[i+k][0].toLowerCase()===b[j+k][0].toLowerCase())) anchors.add(i-j);
  }
  if(anchors.size!==1)return next;
  const at=[...anchors][0]; return (at>0 ? previous.slice(0,a[at].index)+next : next).slice(-6000);
}
class PreviewTap {
  constructor(show, failed) { this.show=show;this.failed=failed;this.buffer=new Float32Array(96000);this.count=0;this.offset=0;this.sum=0;this.n=0;this.next=24000;this.busy=false;this.pending=null;this.voiced=false;this.previous='';this.failures=0;this.abort=new AbortController(); }
  feed(samples, rate) {
    if(this.abort.signal.aborted || this.failures>=3 || rate<16000)return;
    for(const value of samples) {
      if(Math.abs(value)>.008)this.voiced=true;
      this.sum+=value;this.n++;this.offset+=16000;
      if(this.offset<rate)continue;
      this.buffer[this.count++%96000]=this.sum/this.n;this.offset-=rate;this.sum=this.n=0;
    }
    if(this.count<this.next)return;this.next=this.count+24000;
    if(!this.voiced)return;this.voiced=false;
    const length=Math.min(this.count,96000), audio=new Float32Array(length);
    for(let i=0;i<length;i++)audio[i]=this.buffer[(this.count-length+i)%96000];
    this.pending={wav:pcmWave(audio),rolling:this.count>96000};this.pump();
  }
  async pump() {
    if(this.busy || !this.pending || this.abort.signal.aborted || this.failures>=3)return;
    const {wav,rolling}=this.pending;this.pending=null;this.busy=true;
    try {
      const form=new FormData();form.append('file',wav,'preview.wav');
      const response=await fetch('/api/remote/asr-preview',{method:'POST',body:form,signal:this.abort.signal});
      const value=await response.json();if(!response.ok || typeof value.text!=='string')throw Error('preview');
      this.failures=0;
      if(value.text.trim() && !this.abort.signal.aborted) { this.previous=rolling?mergePreview(this.previous,value.text.trim()):value.text.trim();this.show(this.previous); }
    } catch { if(!this.abort.signal.aborted && ++this.failures>=3)this.failed(); }
    finally {this.busy=false;this.pump();}
  }
  close() {this.pending=null;this.abort.abort();this.buffer.fill(0);}
}
export class WebDictation {
  constructor({button,panel,path,preview,status,getScope,getDraft,saveDraft,onBusy,notify}) {
    Object.assign(this,{button,panel,path,preview,status,getScope,getDraft,saveDraft,onBusy,notify});
    this.idleIcon=button.innerHTML;this.active=null;
    button.addEventListener('click',()=>void this.toggle());
  }
  render() {
    const a=this.active, visible=!!a && a.scope===this.getScope();this.panel.hidden=!visible;
    this.preview.textContent=visible?a.text:'';this.preview.hidden=!this.preview.textContent;
  }
  async toggle() {
    if(this.active?.recorder?.state==='recording'){this.active.recorder.stop();return;}
    if(this.active || !this.getScope())return;
    if(!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder)return this.notify('Для микрофона нужен доверенный HTTPS и современный браузер.',true);
    const a={scope:this.getScope(),text:'',chunks:[],stopped:false};this.active=a;this.onBusy(true,null);this.render();
    this.status.textContent='Подключаю микрофон…';
    try {
      // Unlock Web Audio while still inside the tap (important on mobile Safari).
      try { const Context=window.AudioContext || window.webkitAudioContext;a.context=new Context();void a.context.resume().catch(()=>{}); } catch { /* Recorder can still work. */ }
      a.stream=await navigator.mediaDevices.getUserMedia({audio:true});
      if(a.scope!==this.getScope()){this.finish(a);return;}
      const mime=['audio/mp4','audio/webm;codecs=opus','audio/webm'].find(type=>MediaRecorder.isTypeSupported(type)) || '';
      a.recorder=new MediaRecorder(a.stream,mime?{mimeType:mime}:{});
      a.recorder.addEventListener('dataavailable',event=>{if(event.data.size)a.chunks.push(event.data);});
      a.recorder.addEventListener('stop',()=>void this.transcribe(a));
      a.recorder.addEventListener('error',()=>{this.notify('Ошибка записи микрофона.',true);if(a.recorder.state==='recording')a.recorder.stop();else this.finish(a);});
      // Recording must not wait on optional audio analysis or preview readiness.
      a.recorder.start(500);this.onBusy(true,a.recorder);this.button.textContent='■';this.button.setAttribute('aria-label','Завершить запись');this.button.classList.add('recording');
      try {
        if(!a.context || a.context.state!=='running')throw Error('Audio analysis unavailable');
        a.source=a.context.createMediaStreamSource(a.stream);a.analyser=a.context.createAnalyser();a.analyser.fftSize=1024;a.source.connect(a.analyser);
        a.tap=new PreviewTap(text=>{if(this.active===a){a.text=text;this.render();}},()=>{if(a.scope===this.getScope())this.status.textContent='Запись идёт · предварительный текст недоступен';});
        a.processor=a.context.createScriptProcessor(4096,1,1);
        a.processor.onaudioprocess=event=>a.tap.feed(event.inputBuffer.getChannelData(0),event.inputBuffer.sampleRate);
        a.gain=a.context.createGain();a.gain.gain.value=0;a.source.connect(a.processor);a.processor.connect(a.gain);a.gain.connect(a.context.destination);
        const values=new Float32Array(1024), reduce=matchMedia('(prefers-reduced-motion: reduce)').matches;
        const draw=()=>{if(a.stopped)return;a.analyser.getFloatTimeDomainData(values);this.path.setAttribute('d',wavePath(values,reduce));a.frame=requestAnimationFrame(draw);};draw();
      } catch {this.stopTap(a); /* Full recording remains usable without a Web Audio tap. */}
      this.status.textContent=a.tap?'Говорите · текст предварительный':'Запись идёт · предварительный текст недоступен';
      a.timer=setTimeout(()=>{if(a.recorder.state==='recording')a.recorder.stop();},5*60000);
    } catch(error) {this.notify('Не удалось начать запись: '+error.message,true);if(a.scope===this.getScope())this.status.textContent='';this.finish(a);}
  }
  stopTap(a) {
    cancelAnimationFrame(a.frame);a.tap?.close();a.tap=null;
    if(a.processor)a.processor.onaudioprocess=null;
    for(const node of [a.source,a.processor,a.gain,a.analyser])try{node?.disconnect();}catch{/* already disconnected */}
    if(a.context && a.context.state!=='closed')void a.context.close().catch(()=>{});
    this.path.setAttribute('d','M0 12 L320 12');
  }
  async transcribe(a) {
    if(a.stopped)return;a.stopped=true;clearTimeout(a.timer);this.stopTap(a);a.stream.getTracks().forEach(track=>track.stop());
    this.button.innerHTML=this.idleIcon;this.button.setAttribute('aria-label','Надиктовать');this.button.classList.remove('recording');
    if(a.scope===this.getScope())this.status.textContent='Уточняю запись…';
    try {
      const form=new FormData(),mime=a.recorder.mimeType || 'audio/webm';
      form.append('file',new Blob(a.chunks,{type:mime}),'dictation.'+(mime.includes('mp4')?'m4a':'webm'));
      form.append('model','gigaam-v3-e2e-rnnt');form.append('language','ru');
      const response=await fetch('/api/remote/asr',{method:'POST',body:form});const value=await response.json();
      if(!response.ok || typeof value.text!=='string')throw Error(value.error || 'ASR не вернул текст');
      const text=[this.getDraft(a.scope).trim(),value.text.trim()].filter(Boolean).join(' ');this.saveDraft(a.scope,text);
      if(a.scope!==this.getScope())this.notify('Диктовка сохранена в черновике исходного чата.');
      else this.status.textContent='Готово — проверьте текст перед отправкой';
    } catch(error) {this.notify(error.message,true);if(a.scope===this.getScope())this.status.textContent='Не удалось распознать запись';}
    finally {this.finish(a);}
  }
  finish(a) {
    a.stopped=true;clearTimeout(a.timer);this.stopTap(a);a.stream?.getTracks().forEach(track=>track.stop());
    this.button.innerHTML=this.idleIcon;this.button.setAttribute('aria-label','Надиктовать');this.button.classList.remove('recording');
    if(this.active===a)this.active=null;this.onBusy(false,null);this.render();
  }
}
