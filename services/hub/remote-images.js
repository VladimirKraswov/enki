/* Explicit image viewing. The relay receives only message/part IDs, never a path. */
export function imageBlob(url) {
  if(typeof url!=='string' || url.length>32_000_000)throw Error('Изображение слишком велико.');
  const match=/^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/]+={0,2})$/.exec(url);
  if(!match)throw Error('Неподдерживаемый формат изображения.');
  const raw=atob(match[2]),bytes=new Uint8Array(raw.length);
  for(let i=0;i<raw.length;i++)bytes[i]=raw.charCodeAt(i);
  return new Blob([bytes],{type:match[1]});
}
export async function loadRemoteImage(api,{device,session,message,part},signal) {
  if(AbortSignal.any)signal=AbortSignal.any([signal,AbortSignal.timeout(90000)]);
  const deadline=Date.now()+90000,chunks=[];
  let offset=0,total=null,digest=null;
  do {
    signal.throwIfAborted();
    const id=crypto.randomUUID();
    const created=await api('command',{id,device,session,kind:'image.read',payload:{message,part,offset}},signal);
    if(created.id!==id)throw Error('Не совпала квитанция изображения.');
    let result;
    while(Date.now()<deadline) {
      signal.throwIfAborted();
      const status=await api('command?id='+encodeURIComponent(id),undefined,signal);
      if(status.state==='error')throw Error(status.result?.error || 'Не удалось загрузить изображение.');
      if(status.state==='done'){result=status.result;break;}
      await new Promise((resolve,reject)=>{
        const abort=()=>{clearTimeout(timer);reject(signal.reason);};
        const timer=setTimeout(()=>{signal.removeEventListener('abort',abort);resolve();},400);
        signal.addEventListener('abort',abort,{once:true});
      });
    }
    if(!result)throw Error('Компьютер не успел передать изображение. Проверьте связь.');
    if(result.offset!==offset || !Number.isSafeInteger(result.total) || result.total<=0 || result.total>32_000_000 || typeof result.data!=='string' || result.data.length>192*1024 || !result.data.length || result.next!==offset+result.data.length || result.next>result.total || typeof result.digest!=='string')
      throw Error('Некорректный фрагмент изображения.');
    if(total!==null && (total!==result.total || digest!==result.digest))throw Error('Изображение изменилось во время загрузки.');
    total=result.total;digest=result.digest;chunks.push(result.data);offset=result.next;
  } while(offset<total);
  signal.throwIfAborted();return imageBlob(chunks.join(''));
}
export class ImageViewer {
  constructor({dialog,image,status,title}) {
    Object.assign(this,{dialog,image,status,title});this.generation=0;
    dialog.addEventListener('close',()=>this.clear());
  }
  clear(){this.dialog.classList.remove('zoomed');const zoom=this.dialog.querySelector('#image-zoom');if(zoom){zoom.setAttribute('aria-pressed','false');zoom.textContent='Масштаб 100%';}this.generation++;this.abort?.abort();this.image.removeAttribute('src');this.image.hidden=true;if(this.owned)URL.revokeObjectURL(this.owned);this.owned=null;}
  close(){this.clear();if(this.dialog.open)this.dialog.close();}
  async open(name,source) {
    this.clear();const generation=this.generation;this.abort=new AbortController();
    this.title.textContent=name || 'Изображение';this.status.textContent='Загружаю изображение…';
    if(!this.dialog.open)this.dialog.showModal();
    try {
      const result=typeof source==='function'?await source(this.abort.signal):source;
      if(generation!==this.generation || !this.dialog.open)return;
      const url=result instanceof Blob?(this.owned=URL.createObjectURL(result)):result;
      // Strings come only from this browser's own pending File object URLs.
      if(typeof url!=='string' || !url.startsWith('blob:'))throw Error('Изображение недоступно.');
      this.image.src=url;await this.image.decode();
      if(generation!==this.generation || !this.dialog.open)return;
      this.image.alt=name || 'Изображение';this.image.hidden=false;this.status.textContent='';
    } catch(error) {
      if(generation===this.generation && this.dialog.open){this.image.hidden=true;this.status.textContent=error.message || 'Не удалось открыть изображение.';}
    }
  }
}
