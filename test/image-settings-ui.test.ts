// @vitest-environment jsdom
import {act,createElement} from 'react';import {createRoot} from 'react-dom/client';import {expect,it,vi} from 'vitest';
const calls=vi.hoisted(()=>({invoke:vi.fn(),invalidate:vi.fn()}));
vi.mock('../src/capabilities/integration',()=>({capabilityNative:calls.invoke,invalidateCapabilities:calls.invalidate}));
import Settings from '../src/components/ImageGenerationSettings';
it('loads redacted settings, changes API without inference and saves a key only when explicitly replacing',async()=>{
 vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);
 const settings={enabled:false,endpoint:'http://127.0.0.1/api/images'};
 calls.invoke.mockImplementation(async(_cmd,args)=>({settings:args.settings??settings,hasKey:true}));
 const node=document.createElement('div');document.body.append(node);const root=createRoot(node);
 try{await act(async()=>root.render(createElement(Settings)));
 expect(calls.invoke.mock.calls[0]).toEqual(['image_settings',{settings:null,apiKey:null}]);
 expect(document.body.textContent).toContain('сохранён');expect(document.querySelector('input[type=password]')).toBeNull();
 await act(async()=>{document.querySelector<HTMLInputElement>('[aria-label="Включить генерацию"]')!.click()});
 await act(async()=>{Array.from(document.querySelectorAll('button')).find(b=>b.textContent==='Сохранить генератор')!.click()});
 const saves=calls.invoke.mock.calls.filter(([cmd])=>cmd==='image_settings');
 expect(saves.at(-1)).toEqual(['image_settings',{settings:{...settings,enabled:true},apiKey:null}]);expect(calls.invalidate).toHaveBeenCalledOnce();
 // Only settings reads/probes after saving: no generation and no model switch.
 expect(calls.invoke.mock.calls.filter(([cmd])=>cmd==='image_job'||cmd==='image_model_warm')).toHaveLength(0);
 expect(calls.invoke.mock.calls.every(([cmd])=>cmd==='image_settings'||cmd==='image_probe')).toBe(true);
 }finally{await act(async()=>root.unmount());node.remove();vi.unstubAllGlobals()}
});

it('lists the service models, switches one and shows its load progress',async()=>{
 vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);
 const settings={enabled:true,endpoint:'http://127.0.0.1/api/images'};
 const health={status:'ready',models:[{id:'z-image-turbo',title:'Z-Image Turbo',modes:['text-to-image']},{id:'qwen-image-edit-2511',title:'Qwen-Image-Edit 2511',modes:['text-to-image','image-edit']}],engine:{device:'Tesla V100'}};
 let warmJob:any={id:'01234567-1234-1234-1234-123456789abc',state:'running',model:'qwen-image-edit-2511',progress:{phase:'prepare',percent:0}};
 calls.invoke.mockImplementation(async(cmd,args)=>{
  if(cmd==='image_settings')return {settings:args.settings??settings,hasKey:true};
  if(cmd==='image_probe')return health;
  if(cmd==='image_model_warm')return warmJob;
  if(cmd==='image_job')return warmJob;
  throw Error('unexpected '+cmd);
 });
 const node=document.createElement('div');document.body.append(node);const root=createRoot(node);
 try{
  await act(async()=>root.render(createElement(Settings)));
  const select=document.querySelector<HTMLSelectElement>('[aria-label="Модель генерации"]')!;
  expect(select).not.toBeNull();
  expect(Array.from(select.options).map(o=>o.textContent)).toContain('Qwen-Image-Edit 2511 — рисунок и правка');
  await act(async()=>{select.value='qwen-image-edit-2511';select.dispatchEvent(new Event('change',{bubbles:true}))});
  const button=Array.from(document.querySelectorAll('button')).find(b=>b.textContent==='Переключить сейчас')!;
  await act(async()=>{button.click()});
  expect(calls.invoke.mock.calls.some(([cmd,args])=>cmd==='image_model_warm'&&args.model==='qwen-image-edit-2511')).toBe(true);
  // The bar carries the service percent, and the model is named in the text.
  warmJob={id:warmJob.id,state:'running',model:'qwen-image-edit-2511',progress:{phase:'sampling',step:1,steps:1,percent:100}};
  // The card polls once a second, so the test waits for one real interval.
  await act(async()=>{await new Promise(r=>setTimeout(r,1200))});
  expect(document.querySelector('[aria-label="Переключение модели"]')).not.toBeNull();
  warmJob={id:warmJob.id,state:'completed',model:'qwen-image-edit-2511',progress:{phase:'done',percent:100}};
  await act(async()=>{await new Promise(r=>setTimeout(r,1200))});
  expect(document.body.textContent).toContain('Модель готова: Qwen-Image-Edit 2511');
 }finally{await act(async()=>root.unmount());node.remove();vi.unstubAllGlobals()}
});

// Владелец не должен нажимать «Проверить соединение», чтобы узнать, что
// рисовать нечем: экран сам говорит причину, что не потеряно и что делать.
async function renderWith(probe:(cmd:string,args:any)=>Promise<any>){
 vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);
 const settings={enabled:true,endpoint:'https://192.168.31.223:8443/api/images'};
 calls.invoke.mockImplementation(async(cmd:string,args:any)=>cmd==='image_settings'?{settings:args.settings??settings,hasKey:true}:probe(cmd,args));
 const node=document.createElement('div');document.body.append(node);const root=createRoot(node);
 await act(async()=>root.render(createElement(Settings)));
 return {warning:document.querySelector('.settings-warning')?.textContent??'',node:()=>node,unmount:async()=>{await act(async()=>root.unmount());node.remove();vi.unstubAllGlobals()}};
}

it('says the generator is paused as soon as the screen opens, without a press',async()=>{
 const view=await renderWith(async(cmd)=>cmd==='image_probe'?Promise.resolve({status:'degraded',engine:{name:'ComfyUI',device:null,error:'engine_unavailable'},models:[],queue:{pending:2,running:0}}):Promise.resolve({}));
 try{
  expect(view.warning).toContain('V100');
  expect(view.warning).toContain('на паузе');
  expect(view.warning).toContain('в очереди 2');
  expect(view.warning).toContain('Проверить соединение');
 }finally{await view.unmount()}
});

it('names the address and the hub when nothing answers at all',async()=>{
 const view=await renderWith(async(cmd)=>cmd==='image_probe'?Promise.reject(new Error('Load failed')):Promise.resolve({}));
 try{
  expect(view.warning).toContain('https://192.168.31.223:8443/api/images');
  expect(view.warning).toContain('CT206');
  expect(view.warning).not.toContain('Load failed');
 }finally{await view.unmount()}
});

it('keeps a draft probe separate and rechecks a saved URL even when enabled and key presence stay unchanged',async()=>{
 const oldUrl='https://192.168.31.223:8443/api/images';
 const nextUrl='http://127.0.0.1/api/images';
 const addresses:string[]=[];
 const view=await renderWith(async(cmd,args)=>{
  expect(cmd).toBe('image_probe');addresses.push(args.settings.endpoint);
  if(args.settings.endpoint===oldUrl)return {status:'degraded',models:[{id:'old',title:'Старая модель'}]};
  return {status:'ready',models:[{id:'new',title:'Новая модель'}]};
 });
 try{
  const node=view.node();
  const click=async(text:string)=>act(async()=>Array.from(node.querySelectorAll('button')).find(b=>b.textContent===text)!.click());
  const endpoint=node.querySelector<HTMLInputElement>('[aria-label="URL генератора"]')!;
  await act(async()=>{
   Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(endpoint,nextUrl);
   endpoint.dispatchEvent(new Event('input',{bubbles:true}));
  });
  expect(Array.from(node.querySelectorAll('button')).find(b=>b.textContent==='Проверить соединение')?.disabled).toBe(true);
  expect(Array.from(node.querySelectorAll('button')).find(b=>b.textContent==='Сохранить генератор')?.disabled).toBe(true);
  expect(addresses).toEqual([oldUrl]);
  await act(async()=>node.querySelector<HTMLInputElement>('label input[type="checkbox"]')!.click());
  await act(async()=>{
   const input=node.querySelector<HTMLInputElement>('[aria-label="API-ключ генератора"]')!;
   Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(input,'draft-fixture');
   input.dispatchEvent(new Event('input',{bubbles:true}));
  });
  await click('Проверить соединение');
  expect(calls.invoke.mock.calls.at(-1)?.[1]).toMatchObject({apiKey:'draft-fixture'});
  expect(addresses).toEqual([oldUrl,nextUrl]);
  expect(node.querySelector('.settings-warning')?.textContent).toContain('Сохранённое подключение');
  expect(node.textContent).toContain('Черновик подключения');
  expect(node.querySelector('[aria-label="Модель генерации"]')?.textContent).not.toContain('Новая модель');
  await click('Сохранить генератор');
  expect(addresses).toEqual([oldUrl,nextUrl,nextUrl]);
  expect(node.querySelector('.settings-warning')).toBeNull();
  expect(node.querySelector('[aria-label="Модель генерации"]')?.textContent).toContain('Новая модель');
 }finally{await view.unmount()}
});

it('stays quiet when ComfyUI really answered',async()=>{
 const view=await renderWith(async(cmd)=>cmd==='image_probe'?Promise.resolve({status:'ready',engine:{name:'ComfyUI',device:'Tesla V100',vram_free_mib:14000},models:[{id:'qwen',title:'Qwen-Image',modes:['text-to-image']}],queue:{pending:0,running:0}}):Promise.resolve({}));
 try{expect(view.warning).toBe('')}finally{await view.unmount()}
});
