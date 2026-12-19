import {expect,it,vi} from 'vitest';
import {incident} from '../src/diagnostics/incidents';
const invoke=vi.hoisted(()=>vi.fn().mockRejectedValue(Error('offline')));
vi.mock('@tauri-apps/api/core',()=>({invoke}));
it('batches bursts without raw errors or retry storms',async()=>{
 vi.stubGlobal('window',{__TAURI_INTERNALS__:{}});vi.useFakeTimers();
 try {
   for(let i=0;i<500;i++)incident('voice.empty');incident('task.verification');
   expect(invoke).not.toHaveBeenCalled();await vi.advanceTimersByTimeAsync(2000);await vi.dynamicImportSettled();
   expect(invoke).toHaveBeenCalledWith('record_incidents',{counts:{'voice.empty':500,'task.verification':1}});
   await vi.advanceTimersByTimeAsync(60000);expect(invoke).toHaveBeenCalledOnce();
 }finally{vi.useRealTimers();vi.unstubAllGlobals();}
});
