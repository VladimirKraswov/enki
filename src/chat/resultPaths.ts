import type {MessagePart} from '../api/types';
import {generatedFileUrl} from '../images/results';

// Never interpret command lines, expand variables, follow URLs or guess a directory by filename.
export function resultPath(raw:string, directory:string):string | undefined {
  if (!raw || !directory || raw.length>4096 || /[\p{Cc}\p{Cf}]/u.test(raw+directory)) return;
  const win = /^[a-z]:[\\/]/i.test(directory);
  if (!win && !directory.startsWith('/')) return;
  const normalize = (s:string)=>win?s.replace(/\\/g,'/'):s;
  const input = normalize(raw), root = normalize(directory);
  if (input.startsWith('~') || input.includes('\\') || input.startsWith('//') || root.startsWith('//')) return;
  const absolute = win ? /^[a-z]:\//i.test(input) : input.startsWith('/');
  if (win && input.startsWith('/')) return;
  const path = (absolute ? input : root.replace(/\/$/,'')+'/'+input.replace(/^\.\//,'')).replace(/\/$/,'');
  const tail = path.slice(win?3:1);
  if (/[:*?"<>|]/.test(tail) || tail.split('/').some(p=>!p || p==='.' || p==='..' || (win && /[. ]$/.test(p)))) return;
  return win ? path.replace(/\//g,'\\') : path;
}

export function resultPaths(parts:readonly MessagePart[], session:string, directory:string, answer:string, images:string[]) {
  const paths = new Set<string>();
  const add = (value:unknown)=>{
    if (typeof value!=='string' || paths.size>=24) return;
    const path=resultPath(value,directory);
    if (path) paths.add(path);
  };
  // Reported paths are navigational hints only, never proof of a successful write.
  for (const match of answer.slice(0,32768).matchAll(/^(?:[-*] )?(?:Результат|Файл|Архив|Папка):\s*`([^`\r\n]+)`/gimu)) add(match[1]);
  for (const url of images) if (generatedFileUrl(url)) add(decodeURIComponent(new URL(url).pathname).replace(/^\/(?=[a-z]:\/)/i,''));
  for (const part of parts) {
    if (part.sessionID!==session || part.type!=='tool' || part.tool!=='write' || part.state?.status!=='completed') continue;
    const input = part.state.input as {path?:unknown;filePath?:unknown}|undefined;
    add(input?.path ?? input?.filePath);
  }
  return [...paths];
}
