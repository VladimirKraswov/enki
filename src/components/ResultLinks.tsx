import {useState} from 'react';
import {store,useAppSelector} from '../state/store';
import {isLocalComputer} from '../state/computer';
import {isNative} from '../native/platform';
import {resultPaths} from '../chat/resultPaths';
import type {MessagePart} from '../api/types';
import {CopyButton} from './CopyButton';

export function ResultLinks({session,parts,answer,images}:{session:string;parts:readonly MessagePart[];answer:string;images:string[]}) {
  const [error,setError]=useState('');
  const {directory,prefs,activeSessionId}=useAppSelector(s=>({directory:s.directory,prefs:s.prefs,activeSessionId:s.activeSessionId}));
  if (activeSessionId!==session || !directory || store.isLegacySession(session)) return null;
  const paths=resultPaths(parts,session,directory,answer,images);
  if (!paths.length) return null;
  const local=()=>isNative() && isLocalComputer(store.state.prefs.endpoint,!!store.currentHost());
  async function reveal(path:string) {
    setError('');
    try {
      const opener=await import('@tauri-apps/plugin-opener');
      if (!local() || store.state.activeSessionId!==session || store.state.directory!==directory || store.state.prefs.endpoint!==prefs.endpoint) return;
      await opener.revealItemInDir(path);
    } catch { setError(`Не удалось показать «${path}». Возможно, объект перемещён или удалён.`); }
  }
  return <div className="result-links">
    <small>{local()?'Показать в папке':'Пути результатов'}</small>
    {paths.map(path=><div key={path}>{local() ? <button type="button" title={path} onClick={()=>void reveal(path)}>{path}</button> : <span>{path}</span>}
      <CopyButton text={path} label="Копировать путь" compact/></div>)}
    {error && <small role="alert">{error}</small>}
  </div>;
}
