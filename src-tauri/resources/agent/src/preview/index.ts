// Explicit web output only: no directory crawl, hidden files or remote paths.
import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import {constants} from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {Type} from 'typebox';
import type {Broker} from '../control/broker.ts';
import type {SdkExtension} from '../sdk/adapter.ts';
import type {PermissionRule} from '../protocol.ts';
import {evaluate} from '../interaction/access.ts';

const max=64*1024*1024,part=384*1024;
const asset=/\.(html|css|m?js|json|png|jpe?g|webp|gif|svg|ico|avif|glb|gltf|bin|mp3|wav|ogg|mp4|webm|woff2?|wasm)$/i;
const inside=(root:string,file:string)=>{const rel=path.relative(root,file);return !rel.startsWith('..')&&!path.isAbsolute(rel);};
const hash=(data:Buffer)=>createHash('sha256').update(data).digest('hex');
export async function collect(directory:string,folder:string,files:string[],rules:readonly PermissionRule[],full:boolean,signal?:AbortSignal){
  const cwd=await fs.realpath(directory), root=path.resolve(cwd,folder);
  const desktop=path.join(os.homedir(),'Desktop');
  if(!inside(cwd,root)&&!(full&&root!==desktop&&inside(desktop,root)))throw Error('Нужна папка проекта или отдельная папка на рабочем столе с полным доступом.');
  if(root===os.homedir()||root===desktop||root===path.parse(root).root||await fs.realpath(root)!==root)throw Error('Выбери отдельную папку без ссылок.');
  let size=0;const chunks=new Map<string,Buffer>();const manifest:Record<string,string[]>=Object.create(null);
  for(const file of files){
    signal?.throwIfAborted();
    if(!asset.test(file)||file.length>240||file.split('/').some(p=>!/^[-\p{L}\p{N}_][\p{L}\p{N}_. @()-]{0,119}$/u.test(p)||/[. ]$/.test(p)||/^(node_modules|vendor-private|credentials.json|secrets.json|package(-lock)?.json)$/i.test(p)))throw Error('Недопустимый путь или тип ресурса.');
    const target=path.join(root,file);
    if(!inside(root,target)||await fs.realpath(target)!==target)throw Error('Ссылки не публикуются.');
    for(const name of [file,path.relative(cwd,target),target]){
      const access=evaluate(rules,'read',name);if(access==='deny'||access==='ask'||(!full&&access!=='allow'))throw Error('Нет разрешения на чтение ресурса.');
    }
    const stat=await fs.lstat(target);
    if(!stat.isFile()||stat.nlink!==1||stat.size>max-size)throw Error('Нужен обычный файл. Лимит проекта 64 МиБ.');
    const f=await fs.open(target,constants.O_RDONLY|(constants.O_NOFOLLOW??0));
    try{
      const actual=await f.stat();if(actual.ino!==stat.ino||actual.dev!==stat.dev||actual.nlink!==1||await fs.realpath(target)!==target)throw Error('Ресурс изменился.');
      const raw=Buffer.alloc(stat.size);let pos=0;
      while(pos<raw.length){const {bytesRead}=await f.read(raw,pos,raw.length-pos,pos);if(!bytesRead)throw Error('Файл изменился.');pos+=bytesRead;}
      const after=await f.stat();if(after.size!==stat.size||after.ctimeMs!==stat.ctimeMs)throw Error('Файл изменился.');
      if(/\.(html|css|m?js|json|svg|gltf)$/i.test(file)&&/(?:-----BEGIN [\w ]*PRIVATE KEY-----|\b(?:sk-|ghp_|github_pat_)[\w-]{16,}|["']?(?:password|api[_-]?key|access_token|client_secret)["']?\s*[:=]\s*["'][^"']{5,})/i.test(raw.toString()))throw Error('В ресурсе возможен секрет. Подготовь публичную сборку.');
      size+=raw.length;const ids:string[]=[];
      for(let i=0;i<raw.length||i===0;i+=part){const bytes=raw.subarray(i,i+part),key=hash(bytes);ids.push(key);chunks.set(key,bytes);}
      manifest[file]=ids;
    }finally{await f.close();}
  }
  return {manifest,chunks};
}
const parameters=Type.Object({action:Type.Union(['create','update','list','remove'].map(v=>Type.Literal(v))),directory:Type.Optional(Type.String({maxLength:4096})),entry:Type.Optional(Type.String({maxLength:240})),files:Type.Optional(Type.Array(Type.String({maxLength:240}),{maxItems:511})),title:Type.Optional(Type.String({maxLength:100})),id:Type.Optional(Type.String({maxLength:32})),revision:Type.Optional(Type.Integer({minimum:1})),cover:Type.Optional(Type.String({maxLength:240}))},{additionalProperties:false});
interface Version {id:string;rev:number;title:string;size:number}
interface Reply extends Version {browserOrigin:string;missing?:string[];versions?:Version[];removed?:string}
export function previewExtension(broker:Broker,session:string,directory:string,access:()=>{full:boolean;rules:readonly PermissionRule[]}):SdkExtension{
  return {name:'enki-web-preview',factory:pi=>{
    pi.registerTool({name:'web_preview',label:'Предпросмотр сайта',parameters,
      description:'Создай ссылку на готовый HTML-сайт в доверенной домашней сети Hub. Только статическая сборка. directory — каталог проекта, entry — index.html, files — явный полный список остальных ресурсов с относительными путями, cover — необязательный снимок. Не включай секреты. update требует id и revision из list. remove требует id и revision и удаляет все версии.',
      async execute(_call,input,signal){
        const {scope}=await broker.call<{scope:string|null}>('hub.identity',{},signal);if(!scope)throw Error('Подключи Enki Hub.');
        const send=(body:object)=>broker.call<Reply>('hub.request',{scope,path:'remote/preview',body:{...body,session}},signal,30000);
        const {action,id,revision,cover}=input;let result:Reply;
        if(action==='list'||action==='remove')result=await send({action,id,revision});
        else{
          const entry=input.entry||'index.html',title=input.title?.trim()||'Веб-проект';
          const names=[...new Set([entry,...(input.files??[]),...(cover?[cover]:[])])];
          if(!entry.endsWith('.html')||names.length>512||action==='update'&&(!id||!revision))throw Error('Проверь точку входа, список ресурсов и версию.');
          const {rules,full}=access();if(!full)throw Error('Предпросмотр доступен в чате с полным доступом.');
          const {manifest,chunks}=await collect(directory,input.directory||'.',names,rules,full,signal);
          const {missing}=await send({action:'missing',hashes:[...chunks.keys()]});if(!Array.isArray(missing))throw Error('Hub не поддерживает предпросмотр.');
          for(const key of missing){
            signal?.throwIfAborted();const data=chunks.get(key);if(!data)throw Error('Некорректный блок.');
            if(!access().full)throw Error('Доступ изменился.');
            await send({action:'chunk',hash:key,data:data.toString('base64')});
          }
          if(!access().full)throw Error('Доступ изменился.');
          result=await send({action,id,revision,entry,title,files:manifest,cover});
        }
        const link=(row:Version)=>({...row,url:`${result.browserOrigin}/preview/${row.id}/latest/`});
        const details=result.versions?{versions:result.versions.map(link)}:result.removed?{removed:result.removed}:link(result);
        return {content:[{type:'text',text:JSON.stringify(details)}],details};
      }});
    pi.on('before_agent_start',event=>({systemPrompt:event.systemPrompt+'\nДля созданного или изменённого HTML-сайта предложи предпросмотр. Если пользователь просит показать сайт на телефоне или опубликовать в домашней сети, используй web_preview и верни ссылку. Для новой версии используй update. Не публикуй приватные данные.'}));
  }};
}
