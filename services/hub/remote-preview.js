// Never embed the project's scripts or use a URL supplied by an assistant.
const valid=id=>typeof id==='string'&&/^[a-f0-9]{32}$/.test(id);
const path=(id,version='latest')=>`/preview/${id}/${version}/`;
function link(text,url){
  const a=document.createElement('a');a.href=url;a.target='_blank';a.rel='noopener noreferrer';a.textContent=text;a.className='preview-link';return a;
}
export function previewCard(part){
  if(part.tool!=='web_preview'||part.state?.status!=='completed')return;
  let v;try{v=JSON.parse(part.state.output);}catch{return;}
  if(!valid(v?.id)||!Number.isSafeInteger(v.rev))return;
  const card=document.createElement('aside');card.className='web-preview-card';
  const title=document.createElement('b');title.textContent=String(v.title||'Веб-проект').slice(0,100);card.append(title,link('Открыть сайт ↗',path(v.id)),link(`Версия ${v.rev}`,path(v.id,v.rev)));return card;
}
export class PreviewUI{
  constructor($,api){
    this.api=api;this.trigger=$('preview-trigger');this.dialog=$('preview-dialog');this.list=$('preview-list');
    this.trigger.onclick=()=>{this.dialog.showModal();this.refresh(true);};
    $('preview-close').onclick=()=>this.dialog.close();$('preview-reload').onclick=()=>this.refresh(true);
  }
  select(device,session){
    const scope=JSON.stringify([device,session]);
    if(this.scope!==scope){this.scope=scope;this.device=device;this.session=session;this.last=0;this.trigger.hidden=true;this.list.replaceChildren();this.dialog.close();}
    if(session&&device&&Date.now()-this.last>10000)this.refresh(false);
  }
  async refresh(force){
    const scope=this.scope,ticket=this.ticket=Symbol();this.last=Date.now();
    try{
      const {versions}=await this.api('preview',{action:'list',device:this.device,session:this.session},AbortSignal.timeout(7000));
      if(this.scope!==scope||ticket!==this.ticket||!Array.isArray(versions))return;
      const groups=new Map();
      for(const v of versions){if(!valid(v.id)||!Number.isSafeInteger(v.rev))continue;if(!groups.has(v.id))groups.set(v.id,[]);groups.get(v.id).push(v);}
      this.trigger.hidden=!groups.size;
      if(!force&&this.dialog.open)return;
      this.list.replaceChildren();if(!groups.size)this.list.textContent='Нет сохранённых сайтов.';
      for(const [id,rows] of groups){
        rows.sort((a,b)=>b.rev-a.rev);const v=rows[0],card=document.createElement('section');card.className='web-preview-card';
        if(v.cover&&/^[\w -]+\.(png|jpg|webp)$/i.test(v.cover)){const img=document.createElement('img');img.loading='lazy';img.alt='';img.src=path(id,v.rev)+encodeURIComponent(v.cover);card.append(img);}
        const title=document.createElement('b');title.textContent=v.title;card.append(title,link('Открыть сайт ↗',path(id)));
        const copy=document.createElement('button');copy.textContent='Скопировать ссылку';copy.onclick=async()=>{try{await navigator.clipboard.writeText(location.origin+path(id));copy.textContent='Скопировано';}catch{copy.textContent='Зажмите ссылку для копирования';}};card.append(copy);
        const history=document.createElement('details'),label=document.createElement('summary');label.textContent=`Версии (${rows.length})`;history.append(label);
        for(const r of rows){const line=document.createElement('div');line.append(link(`№${r.rev} · ${new Date(r.created*1000).toLocaleString('ru-RU')} · ${Math.ceil(r.size/1024)} КБ`,path(id,r.rev)),link('ZIP',path(id,r.rev)+'@project.zip'));history.append(line);}
        const remove=document.createElement('button');remove.textContent='Удалить с Hub';
        remove.onclick=async()=>{
          if(scope!==this.scope||!confirm('Удалить все версии этого сайта с Hub? Файлы на компьютере останутся.'))return;
          remove.disabled=true;
          try{
            const result=await this.api('preview',{action:'remove',device:this.device,session:this.session,id,revision:v.rev},AbortSignal.timeout(10000));
            if(result.removed!==id)throw Error();if(scope===this.scope)await this.refresh(true);
          }catch{remove.textContent='Удаление не подтверждено. Обновите список.';}
        };
        history.append(remove);card.append(history);this.list.append(card);
      }
    }catch{if(this.scope===scope&&ticket===this.ticket&&force)this.list.textContent='Не удалось загрузить версии. Повторите обновление.';}
  }
}
