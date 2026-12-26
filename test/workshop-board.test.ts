// @vitest-environment jsdom
import {it,expect,vi} from 'vitest';
import {act,createElement as h} from 'react';
import {createRoot} from 'react-dom/client';
import {WorkshopBoard,useWorkshopBoard} from '../src/components/WorkshopBoard';
const request=vi.hoisted(()=>vi.fn());
vi.mock('../src/hub/client',()=>({request}));
it('shows the shared owner, keeps mail inert, unlocks after release and stops polling outside Workshop',async()=>{
 vi.useFakeTimers();vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);
 const div=document.createElement('div'),root=createRoot(div);
 function View({id}:{id?:string}){const data=useWorkshopBoard(id);return id?h(WorkshopBoard,data):null;}
 const row={seq:1,name:'B',device:'B',session:'peer',since:Date.now(),state:'running',task:'test',reply:''};
 request.mockResolvedValueOnce({device:'A',history:[row],lock:row,letters:[{created:1,text:'<img src=x>'}]}).mockResolvedValueOnce({device:'A',history:[{...row,state:'completed',reply:'verified'}],lock:null});
 try{
  await act(async()=>root.render(h(View,{id:'here'})));expect(div.textContent).toContain('B работает · отправка приостановлена');expect(div.textContent).toContain('без запуска');expect(div.querySelector('img')).toBeNull();
  expect(request).toHaveBeenCalledWith('workshop/board?session=here');
  await act(async()=>vi.advanceTimersByTimeAsync(4000));expect(div.textContent).toContain('свободна');expect(div.textContent).toContain('verified');
  act(()=>root.render(h(View,{})));await vi.advanceTimersByTimeAsync(30000);expect(request).toHaveBeenCalledTimes(2);
 }finally{act(()=>root.unmount());vi.useRealTimers();vi.unstubAllGlobals();}
});
