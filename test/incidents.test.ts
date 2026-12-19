import {expect,it,vi} from 'vitest';
import {hubIncident,HubRequestError} from '../src/hub/errors';
import {incident,taskFailure} from '../src/diagnostics/incidents';
const invoke=vi.hoisted(()=>vi.fn().mockRejectedValue(Error('offline')));
vi.mock('@tauri-apps/api/core',()=>({invoke}));
it('distinguishes a native route refusal from HTTP and network failures without logging details',()=>{
 expect(hubIncident('Unsupported Hub API path')).toBe('hub.local_path');
 expect(hubIncident(new HubRequestError('http',400))).toBe('hub.http4xx');
 expect(hubIncident(new HubRequestError('http',503))).toBe('hub.http5xx');
 expect(hubIncident(new HubRequestError('network'))).toBe('hub.network');
 expect(hubIncident('private server response')).toBe('hub.failure');
});
it('batches bursts without raw errors or retry storms',async()=>{
 vi.stubGlobal('window',{__TAURI_INTERNALS__:{}});vi.useFakeTimers();
 try {
   for(let i=0;i<500;i++)incident('voice.empty');incident('task.verification');
   taskFailure('a','one',false);taskFailure('a','one',false);taskFailure('b','one',false);
   expect(invoke).not.toHaveBeenCalled();await vi.advanceTimersByTimeAsync(2000);await vi.dynamicImportSettled();
   expect(invoke).toHaveBeenCalledWith('record_incidents',{counts:{'voice.empty':500,'task.verification':1,'task.failure':2}});
   await vi.advanceTimersByTimeAsync(60000);expect(invoke).toHaveBeenCalledOnce();
 }finally{vi.useRealTimers();vi.unstubAllGlobals();}
});
