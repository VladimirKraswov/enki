// @vitest-environment jsdom
import {act,createElement} from 'react';import {createRoot,type Root} from 'react-dom/client';import {afterEach,beforeEach,expect,it,vi} from 'vitest';
const calls=vi.hoisted(()=>({invoke:vi.fn()}));
vi.mock('../src/capabilities/integration',()=>({capabilityNative:calls.invoke,invalidateCapabilities:vi.fn()}));
vi.mock('../src/state/store',()=>({useAppSelector:()=>'/work/project'}));
import ImageJobProgress from '../src/components/ImageJobProgress';
const ID='01234567-1234-1234-1234-123456789abc';
let root:Root|undefined,node:HTMLElement;
beforeEach(()=>{vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);node=document.createElement('div');document.body.append(node);root=createRoot(node);calls.invoke.mockReset()});
afterEach(async()=>{await act(async()=>root?.unmount());node.remove();vi.unstubAllGlobals();vi.useRealTimers()});
const render=async(props:any)=>{await act(async()=>root!.render(createElement(ImageJobProgress,{jobId:ID,...props})));await act(async()=>{await Promise.resolve()})};
it('shows the real engine phase and cancels through the native proxy',async()=>{
 calls.invoke.mockImplementation(async (command:string)=>command==='image_job'
  ?{id:ID,state:'running',progress:{phase:'sampling',step:2,steps:4,percent:50}}
  :{id:ID,state:'cancelled'});
 await render({hasImages:false});
 expect(calls.invoke).toHaveBeenCalledWith('image_job',{jobId:ID});
 expect(node.textContent).toContain('Рисую 2 из 4');
 expect(node.textContent).toContain('50%');
 expect(node.querySelector('[role=progressbar]')?.getAttribute('aria-valuenow')).toBe('50');
 expect(node.querySelector('.image-skeleton')).not.toBeNull();
 expect(node.querySelector('.image-skeleton')?.getAttribute('style')).toContain('aspect-ratio');
 await act(async()=>{Array.from(node.querySelectorAll('button')).find(b=>b.textContent==='Отменить')!.click()});
 expect(calls.invoke).toHaveBeenCalledWith('image_job_cancel',{jobId:ID});
 expect(node.textContent).toContain('Генерация отменена');
});
it('stays out of the way when the turn already shows the finished images',async()=>{
 calls.invoke.mockResolvedValue({id:ID,state:'completed'});
 await render({hasImages:true});
 expect(node.textContent).toBe('');
 expect(calls.invoke).not.toHaveBeenCalled();
});
it('saves a finished result itself when the turn ended before the agent retrieved it',async()=>{
 vi.useFakeTimers();
 calls.invoke.mockImplementation(async (command:string)=>{
  if(command==='image_job')return{id:ID,state:'completed',progress:{phase:'done',step:4,steps:4,percent:100}};
  if(command==='image_job_result')return{images:[{name:'image-01.png',url:`file:///work/project/.enki/generated-images/${ID}/image-01.png`}]};
  return 'data:image/png;base64,iVBORw0KGgo=';
 });
 await render({hasImages:false,directory:'/work/project'});
 await act(async()=>{vi.advanceTimersByTime(2600);await Promise.resolve()});
 expect(calls.invoke).toHaveBeenCalledWith('image_job_result',{jobId:ID,directory:'/work/project'});
 await act(async()=>{await Promise.resolve()});
 expect(node.textContent).toContain('Готово');
 expect(node.textContent).toContain('PNG сохранены в рабочей папке');
});
it('shows the service error instead of a fake success',async()=>{
 calls.invoke.mockResolvedValue({id:ID,state:'failed',progress:{phase:'failed',step:0,steps:4,percent:0},error:{code:'engine_error',message:'ComfyUI вернул ошибку генерации'}});
 await render({hasImages:false});
 expect(node.querySelector('.image-skeleton')).toBeNull();
 expect(node.textContent).toContain('Генерация не удалась');
 expect(node.textContent).toContain('ComfyUI вернул ошибку генерации');
 expect(Array.from(node.querySelectorAll('button')).some(b=>b.textContent==='Отменить')).toBe(false);
});
it('waits for an outstanding status request and stops all polling once images are shown',async()=>{
 vi.useFakeTimers();
 let release!:(value:unknown)=>void;
 calls.invoke.mockImplementation(()=>new Promise(resolve=>{release=resolve}));
 await render({hasImages:false});
 await act(async()=>vi.advanceTimersByTimeAsync(6000));
 expect(calls.invoke).toHaveBeenCalledTimes(1);
 await act(async()=>release({id:ID,state:'running'}));
 await render({hasImages:true});
 await act(async()=>vi.advanceTimersByTimeAsync(6000));
 expect(calls.invoke).toHaveBeenCalledTimes(1);
});
it('uses live Code Mode progress without a duplicate native poll',async()=>{
 await render({hasImages:false,knownState:'running',liveJob:{id:ID,state:'running',live:true,width:640,height:480,progress:{phase:'sampling',step:2,steps:4,percent:50}}});
 expect(node.textContent).toContain('Рисую 2 из 4');
 expect(node.querySelector('[role=progressbar]')?.getAttribute('aria-valuenow')).toBe('50');
 expect(calls.invoke).not.toHaveBeenCalled();
 await render({hasImages:true,knownState:'completed'});
 expect(node.textContent).toBe('');
});
it('shows the coarse frame the engine sends while sampling',async()=>{
 calls.invoke.mockImplementation(async (command:string)=>command==='image_job'
  ?{id:ID,state:'running',progress:{phase:'sampling',step:3,steps:8,percent:38,preview:true}}
  :command==='image_job_preview'?'data:image/jpeg;base64,AAAA'
  :{id:ID,state:'running'});
 await render({hasImages:false});
 await act(async()=>{await new Promise(resolve=>setTimeout(resolve,0))});
 expect(calls.invoke).toHaveBeenCalledWith('image_job_preview',{jobId:ID});
 const image=node.querySelector('img.image-preview');
 expect(image?.getAttribute('src')).toBe('data:image/jpeg;base64,AAAA');
 expect(image?.getAttribute('alt')).toBe('Промежуточный кадр генерации');
 // The placeholder shimmer is replaced, and the frame is named a draft, so nobody
  // mistakes it for the finished picture.
 expect(node.querySelector('.image-skeleton-shimmer')).toBeNull();
 expect(node.textContent).toContain('черновик');
});
it('asks nothing about previews while the engine sends none',async()=>{
 calls.invoke.mockResolvedValue({id:ID,state:'running',progress:{phase:'sampling',step:1,steps:8,percent:12}});
 await render({hasImages:false});
 await act(async()=>{await new Promise(resolve=>setTimeout(resolve,0))});
 expect(calls.invoke.mock.calls.filter(call=>call[0]==='image_job_preview').length).toBe(0);
 expect(node.querySelector('.image-skeleton-shimmer')).not.toBeNull();
});
it('queues without fabricated measurements, then retains the last preview through delivery',async()=>{
 vi.useFakeTimers();
 const liveJob={id:ID,state:'queued',live:true,width:768,height:512};
 await render({hasImages:false,knownState:'queued',liveJob});
 const canvas=node.querySelector('.image-canvas');
 expect(canvas?.getAttribute('style')).toContain('768 / 512');
 expect(node.textContent).toContain('В очереди');
 expect(node.querySelector('[role=progressbar]')?.hasAttribute('aria-valuenow')).toBe(false);
 expect(node.querySelector('.image-job-eta')).toBeNull();
 calls.invoke.mockResolvedValue('data:image/jpeg;base64,AAAA');
 await render({hasImages:false,knownState:'running',liveJob:{...liveJob,state:'running',progress:{phase:'sampling',preview:true,step:1,steps:8}}});
 expect(node.querySelector('img.image-preview')).not.toBeNull();
 expect(node.querySelector('[role=status]')?.textContent).toBe('Рисую изображение');
 await render({hasImages:false,directory:'/work/project',knownState:'completed',liveJob:{...liveJob,state:'completed'}});
 await act(async()=>vi.advanceTimersByTimeAsync(4000));
 expect(node.querySelector('.image-canvas')).toBe(canvas);
 expect(node.querySelector('img.image-preview')).not.toBeNull();
 expect(node.querySelector('[role=progressbar]')).toBeNull();
 expect(calls.invoke.mock.calls.map(([command])=>command)).toEqual(['image_job_preview']);
});
it('keeps live progress after an unconfirmed cancel without replaying the request',async()=>{
 calls.invoke.mockRejectedValue(Error('connection closed'));
 const liveJob={id:ID,state:'running',live:true,progress:{phase:'sampling',percent:50}};
 await render({hasImages:false,knownState:'running',liveJob});
 await act(async()=>Array.from(node.querySelectorAll('button')).find(b=>b.textContent==='Отменить')!.click());
 expect(node.querySelector('[role=alert]')?.textContent).toContain('Отмена не подтверждена');
 expect(node.querySelector('[role=progressbar]')?.getAttribute('aria-valuenow')).toBe('50');
 expect(calls.invoke.mock.calls.map(([command])=>command)).toEqual(['image_job_cancel']);
});
