import {it,expect} from 'vitest';
import {imageBlob,loadRemoteImage,ImageViewer} from '../services/hub/remote-images.js';
import {JSDOM} from 'jsdom';
const url='data:image/png;base64,aGVsbG8=';
const scope={device:'one',session:'session',message:'message',part:'part'};
it('reads bounded image chunks only through the selected device/session IDs',async()=>{
  const calls:any[]=[];let pending:any;
  const api=async(path:string,body?:any)=>{
    if(body){calls.push(body);pending=body;return {id:body.id};}
    expect(path).toContain(pending.id);
    const offset=pending.payload.offset,next=Math.min(url.length,offset+12);
    return {state:'done',result:{data:url.slice(offset,next),offset,next,total:url.length,digest:'same'}};
  };
  const blob=await loadRemoteImage(api,scope,new AbortController().signal);
  expect(blob.type).toBe('image/png');expect(await blob.text()).toBe('hello');
  expect(calls.length).toBeGreaterThan(1);
  for(const call of calls)expect(call).toMatchObject({device:'one',session:'session',kind:'image.read',payload:{message:'message',part:'part'}});
});
it('closing or changing chat fences a late image response and aborts loading',async()=>{
  const dom=new JSDOM('<dialog><img hidden><p></p><h2></h2></dialog>'),d=dom.window.document;
  const dialog=d.querySelector('dialog')!;
  dialog.showModal=()=>dialog.setAttribute('open','');
  dialog.close=()=>{dialog.removeAttribute('open');dialog.dispatchEvent(new dom.window.Event('close'));};
  const image=d.querySelector('img')!,viewer=new ImageViewer({dialog,image,status:d.querySelector('p'),title:d.querySelector('h2')});
  let resolve!:(blob:Blob)=>void,signal!:AbortSignal;
  const opening=viewer.open('old.png',(s:AbortSignal)=>{signal=s;return new Promise<Blob>(r=>resolve=r);});
  viewer.close();resolve(imageBlob(url));await opening;
  expect(signal.aborted).toBe(true);expect(dialog.open).toBe(false);expect(image.getAttribute('src')).toBeNull();
  dom.window.close();
});
it('rejects paths, remote URLs and active SVG payloads',()=>{
  for(const value of ['file:///private/image.png','https://example.com/image.png','data:image/svg+xml;base64,PHN2Zz4='])expect(()=>imageBlob(value)).toThrow();
});
it('cancelling the viewer never starts another image command',async()=>{
  const controller=new AbortController();controller.abort();let called=false;
  await expect(loadRemoteImage(async()=>{called=true;},scope,controller.signal)).rejects.toThrow();expect(called).toBe(false);
});
it('rejects a changing image and does not assemble mismatched chunks',async()=>{
  let pending:any,count=0;
  const api=async(_path:string,body?:any)=>{
    if(body){pending=body;return {id:body.id};}
    const offset=pending.payload.offset,next=Math.min(url.length,offset+12);
    return {state:'done',result:{data:url.slice(offset,next),offset,next,total:url.length,digest:String(count++)}};
  };
  await expect(loadRemoteImage(api,scope,new AbortController().signal)).rejects.toThrow(/изменилось/);
});
