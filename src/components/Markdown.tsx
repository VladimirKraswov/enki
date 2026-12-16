import {lazy, memo, Suspense, useMemo, useRef, useState} from 'react';
import ReactMarkdown, {type Components} from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {safeExternalUrl} from '../util/markdown';
import {highlightCode} from '../chat/highlight';
import {CopyButton} from './CopyButton';
import {Icon} from './Icon';
import {attachmentBlob, type AttachmentSource} from '../attachments/preview';
import {useImageVisibility} from '../images/preview';

const MarkdownImageViewer = lazy(() => import('./AttachmentViewer').then(({AttachmentViewer}) => ({default:AttachmentViewer})));

export function CodeBlock({code,language=''}:{code:string;language?:string}) {
 const [editing,setEditing]=useState(false),[draft,setDraft]=useState('');
 const value=editing?draft:code;
 const html=useMemo(()=>highlightCode(code,language),[code,language]);
 return <section className="code-block" aria-label={`Блок кода${language?' '+language:''}`}>
  <div className="code-toolbar"><span className="code-language">{language||'Текст'}</span>
   {editing&&<span className="code-local">Локальная копия</span>}<span className="spacer"/>
   <button className="message-action" title={editing?'Вернуть исходный код':'Изменить копию кода'} aria-label={editing?'Вернуть исходный код':'Изменить копию кода'} onClick={()=>{if(!editing)setDraft(code);setEditing(!editing);}}><Icon name={editing?'close':'edit'} size={15}/></button>
   <CopyButton text={value} label="Копировать только код"/>
  </div>
  {editing?<><textarea className="code-editor" aria-label="Редактируемая копия кода" spellCheck={false} value={draft} onChange={e=>setDraft(e.target.value)} rows={Math.max(4,Math.min(18,draft.split('\n').length))}/><div className="code-edit-note">Правки только для копирования. Ответ и файлы остаются прежними.</div></>
    :<pre tabIndex={0}><code className="hljs" dangerouslySetInnerHTML={{__html:html}}/></pre>}
 </section>;
}

async function loadMarkdownImage(file: AttachmentSource): Promise<Blob> {
 if (file.url?.startsWith("data:")) return attachmentBlob(file, false);
 if (!file.url) throw Error("Изображение недоступно.");
 const url = new URL(file.url, location.href);
 if (url.origin !== location.origin) throw Error("Внешнее изображение недоступно.");
 const response = await fetch(url, {signal: AbortSignal.timeout(10_000)});
 if (!response.ok) throw Error("Изображение недоступно.");
 return response.blob();
}

function MarkdownImage({src, alt}: {src?: string; alt: string}) {
 const frame = useRef<HTMLSpanElement>(null), visible = useImageVisibility(frame);
 const [failed, setFailed] = useState(false), [attempt, setAttempt] = useState(0), [open, setOpen] = useState(false);
 const name = alt || "Изображение из ответа";
 return <span ref={frame} className="markdown-image-frame">
  {failed || !src ? <span role="status">Не удалось загрузить изображение {src && <button type="button" className="btn small" onClick={() => { setFailed(false); setAttempt(value => value + 1); }}>Повторить</button>}</span>
    : visible && <button type="button" className="markdown-image-open" aria-label={`Открыть ${name}`} onClick={() => setOpen(true)}>
      <img key={attempt} src={src} alt={alt} loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={() => setFailed(true)}/>
    </button>}
  {open && <Suspense fallback={<span role="status">Открываю изображение…</span>}>
    <MarkdownImageViewer files={[{key:src!, name, mime:"image/png", url:src}]} initialKey={src} loadBlob={loadMarkdownImage} onClose={() => setOpen(false)}/>
  </Suspense>}
 </span>;
}

const components:Components={
 pre({node,children}) {
  const code=node?.children[0];
  if(code?.type==='element'&&code.tagName==='code') {
   const text=code.children.map(n=>n.type==='text'?n.value:'').join('').replace(/\n$/,'');
   const classes=Array.isArray(code.properties.className)?code.properties.className:[];
   const language=String(classes.find(x=>String(x).startsWith('language-'))??'').slice(9);
   if(language==='enki-details') return <details className="progress-details"><summary>Технические подробности</summary><pre tabIndex={0}>{text}</pre></details>;
   return <CodeBlock code={text} language={language}/>;
  }
  return <pre>{children}</pre>;
 },
 a({href,children}) {
  const safe=safeExternalUrl(href??null);
  return safe?<a href={safe} onClick={e=>{e.preventDefault();void import('@tauri-apps/plugin-opener').then(x=>x.openUrl(safe)).catch(()=>window.open(safe,'_blank','noopener,noreferrer'));}}>{children}</a>:<span>{children}</span>;
 },
 img({src,alt}) {return <MarkdownImage key={src} src={src} alt={alt??''}/>;},
 // Tables scroll themselves: a squeezed table is worse than a horizontal scroll.
 table({children}) {return <div className="md-table-scroll"><table>{children}</table></div>;},
};
const PAGE_SIZE=32768;
export function needsTextPaging(source:string) {
 return source.length>PAGE_SIZE;
}
// Never turn a normal response into a code viewer just because the author
// used blank lines. For longer prose, break only between complete blocks.
function prosePages(source:string):string[]|undefined {
 if(source.length>8*PAGE_SIZE)return;
 const pages:string[]=[];
 let start=0, boundary=0, fence='';
 for(const line of source.matchAll(/[^\n]*\n|[^\n]+$/g)) {
  const end=line.index+line[0].length;
  if(end-start>PAGE_SIZE){
   if(boundary<=start || end-boundary>PAGE_SIZE)return;
   pages.push(source.slice(start,boundary));start=boundary;
  }
  const marker=/^ {0,3}(`{3,}|~{3,})(.*)/.exec(line[0]);
  if(marker){
   if(!fence)fence=marker[1];
   else if(marker[1].startsWith(fence)&&!marker[2].trim())fence='';
  }else if(!fence&&!line[0].trim())boundary=end;
 }
 pages.push(source.slice(start));
 return pages;
}
function LargeText({source}:{source:string}) {
 const [requested,setPage]=useState(0), size=PAGE_SIZE;
 const prose=useMemo(()=>prosePages(source),[source]);
 const pages=prose?.length??Math.ceil(source.length/size), page=Math.min(requested,pages-1);
 let start=page*size,end=Math.min(source.length,start+size);
 // Include complete UTF-16 pairs at chunk boundaries. Full copy always uses the original.
 if(start>0&&source.charCodeAt(start)>=0xdc00&&source.charCodeAt(start)<=0xdfff)start++;
 if(end<source.length&&source.charCodeAt(end-1)>=0xd800&&source.charCodeAt(end-1)<=0xdbff)end++;
 return <section className={prose?'large-message':'code-block large-message'} aria-label="Большой текст">
  <div className="code-toolbar" style={{flexWrap:'wrap'}}><span>Часть {page+1} из {pages}</span><span className="spacer"/>
   <button className="btn small ghost" disabled={!page} onClick={()=>setPage(page-1)}>Предыдущая часть</button>
   <button className="btn small ghost" disabled={page+1>=pages} onClick={()=>setPage(page+1)}>Следующая часть</button>
   <CopyButton text={source} label="Скопировать весь текст"/>
  </div>
  {prose?<MarkdownBody key={page} source={prose[page]}/>:<pre style={{whiteSpace:'pre-wrap',maxHeight:400,overflow:'auto'}}>{source.slice(start,end)}</pre>}
 </section>;
}
function MarkdownBody({source}:{source:string}) {
 return <div className="md"><ReactMarkdown remarkPlugins={[remarkGfm]} components={components} skipHtml>{source}</ReactMarkdown></div>;
}
export const Markdown=memo(function Markdown({source}:{source:string}) {
 return needsTextPaging(source)?<LargeText source={source}/>:<MarkdownBody source={source}/>;
});
