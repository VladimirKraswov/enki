import {useEffect,useRef,useState} from 'react';
import {attachmentDrafts,type DraftAttachment} from '../attachments/drafts';

export function ZipActions({scope,files,disabled,onPending}:{scope:string;files:readonly DraftAttachment[];disabled:boolean;onPending:(pending:boolean)=>void}) {
  const [preview,setPreview] = useState<File[]>();
  const [error,setError] = useState('');
  const [busy,setBusy] = useState(false);
  const task = useRef<AbortController|null>(null);
  const unpacking = files.length===1 && /\.zip$/i.test(files[0].name);
  useEffect(()=>()=>{task.current?.abort();onPending(false);},[onPending]);
  async function run() {
    if (disabled || task.current) return;
    const controller = new AbortController();
    task.current=controller;
    onPending(true); setBusy(true); setError('');
    try {
      if (preview) await attachmentDrafts.replace(scope,files,preview);
      else {
        const zip = await import('../attachments/modules/zipActions');
        const result = unpacking ? await zip.unpack(files[0].blob,controller.signal) : await zip.pack(files,controller.signal);
        if (!controller.signal.aborted) setPreview(result);
      }
    } catch(e) {
      if (!preview && !controller.signal.aborted) onPending(false);
      if (!controller.signal.aborted) setError(e instanceof Error ? e.message : String(e));
    } finally { task.current=null; setBusy(false); }
  }
  return <div className="zip-actions">
    {preview && <small>Заменить вложения в черновике: {preview.map(f=>f.name).join(', ')}. {unpacking && 'Без папок. '}Файлы на диске не изменятся.</small>}
    <button type="button" className="btn" disabled={disabled||busy} onClick={run}>{busy?'Обработка…':preview?'Заменить вложения':unpacking?'Распаковать ZIP':'Упаковать в ZIP'}</button>
    {(preview || busy) && <button type="button" className="btn" disabled={busy && !!preview} onClick={()=>{task.current?.abort();onPending(false);setPreview(undefined);setError('');}}>Отмена</button>}
    {error && <small role="alert">{error}</small>}
  </div>;
}
