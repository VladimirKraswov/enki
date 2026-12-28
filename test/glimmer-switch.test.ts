import {expect,it,vi} from 'vitest';
import {HubModelServices,switchDetail,type ModelHubTransport} from '../src/models/hub';
import {chooseModel,localEfforts} from '../src/state/modelChoice';
import type {AppState} from '../src/state/types';
const g={providerID:'local-glimmer',modelID:'muse-glimmer-1.5-30b-nvfp4'},q={providerID:'local-qwen',modelID:'qwen38-flash-next'};
const routes=[g,q].map(r=>({...r,agent:'pi',target:r.modelID,service:'rtx5090',label:'5090'}));
it('lists only native levels, without aliases or shared defaults',()=>{
 expect(localEfforts(g.providerID,g.modelID)).toEqual({levels:['low','medium','high','xhigh'],initial:'high'});
 expect(localEfforts(q.providerID,q.modelID)).toEqual({levels:['low','medium','xhigh'],initial:'medium'});
 expect(localEfforts('cloud',q.modelID)).toBeUndefined();
});
const loading={schema:1,operation_id:'t',phase:'loading',ready:false,active_model:null,target_model:g.modelID,elapsed_seconds:5,active_requests:0,error:null,loader:null};
const ready={...loading,ready:true,phase:'ready',active_model:g.modelID};
it('prefers Glimmer High for new chats, not saved chats or explicit drafts',()=>{
 const s={directory:'/p',prefs:{modelChoice:{'/p':q}},connectedProviderIds:[q.providerID,g.providerID],providers:[q,g].map(r=>({id:r.providerID,models:{[r.modelID]:{id:r.modelID}}}))} as unknown as AppState;
 const ctx={projectless:false,defaultVariant:()=> 'medium'};
 expect(chooseModel(s,ctx)).toEqual({...g,variant:'high'});expect(chooseModel(s,{...ctx,draftChoice:q})).toEqual(q);
 s.activeSessionId='chat';expect(chooseModel(s,{...ctx,activeModel:{providerID:q.providerID,id:q.modelID}})).toMatchObject(q);
});
it('shares hardware transitions only within one service, waits for exact readiness, never takes a run lease',async()=>{
 const request=vi.fn(async (path:string)=>path==='catalog'?{schema:1,routes}:path==='prepare'?loading:ready);
 const h=new HubModelServices({identity:async()=>'fixture',request} as unknown as ModelHubTransport);await h.refresh();
 const p=h.warmDraft(g.providerID,g.modelID,'pi');
 await vi.waitFor(()=>expect(h.status(q.providerID,q.modelID,'other','pi')?.phase).toBe('loading'));
 expect(h.status('cloud','other','other','pi')).toBeUndefined();await p;
 expect(h.status(q.providerID,q.modelID,'other','pi')).toBeUndefined();expect(request).toHaveBeenCalledWith('prepare',expect.objectContaining({mode:'select'}),'fixture');
 expect(request.mock.calls.map(x=>x[0])).toContain('status');h.dispose();
});
it('observes a switch in a different chat, including a disconnect and recovery, without selecting',async()=>{
 vi.useFakeTimers();const request=vi.fn().mockResolvedValueOnce({schema:1,routes}).mockResolvedValueOnce(loading).mockRejectedValueOnce(Error('offline')).mockResolvedValueOnce(ready);
 const h=new HubModelServices({identity:async()=>'fixture',request});
 try{h.start();await vi.advanceTimersByTimeAsync(10);expect(h.status(q.providerID,q.modelID,'another','pi')?.phase).toBe('loading');
 await vi.advanceTimersByTimeAsync(1250);expect(h.status(q.providerID,q.modelID,'another','pi')?.phase).toBe('reconnecting');
 await vi.advanceTimersByTimeAsync(1250);expect(h.status(q.providerID,q.modelID,'another','pi')).toBeUndefined();expect(request.mock.calls.map(c=>c[0])).toEqual(['catalog','inspect','inspect','inspect']);}finally{h.dispose();vi.useRealTimers();}
});
it('identifies timer origin without attributing a remote session to the current chat',()=>{
 const initiator={device:'Mac A',kind:'timer',local:true,session:'abcdef12'};
 const state={...loading,schema:1 as const,initiator};
 expect(switchDetail(state,'abcdef12-123')).toContain('По таймеру · этот чат · Mac A');
 expect(switchDetail(state,'other')).toContain('другой чат abcdef12');
 expect(switchDetail({...state,initiator:{...initiator,local:false}},'abcdef12-123')).toContain('По таймеру · чат abcdef12 · Mac A');
});
it('two independent windows observe both cards and only explicit selection changes residency',async()=>{
 vi.useFakeTimers();const v={providerID:'local-qwen4',modelID:'qwen4-35b-a3b',target:'qwen4-35b-a3b',agent:'pi',service:'v100-images',label:'V100'};
 const cards:Record<string,string>={'v100-images':'comfyui',rtx5090:q.modelID};const selects:string[]=[];
 const request=vi.fn(async(path:string,body:any)=>{
  if(path==='catalog')return {schema:1,routes:[...routes,v]};
  const card=body.providerID===v.providerID?v.service:'rtx5090';
  if(path==='prepare'){expect(body.mode).toBe('select');selects.push(body.modelID);cards[card]=body.modelID;}
  return {...ready,active_model:cards[card],target_model:cards[card],activity:{other:1}};
 });
 const clients=[1,2].map(()=>new HubModelServices({identity:async()=>'shared',request} as unknown as ModelHubTransport));
 try{
  for(const c of clients)c.start();await vi.advanceTimersByTimeAsync(20);
  expect(clients[0].mismatch(v.providerID,v.modelID,'pi')?.target).toBe('comfyui');expect(selects).toEqual([]);
  await clients[1].warmDraft(g.providerID,g.modelID,'pi');await vi.advanceTimersByTimeAsync(3600);
  expect(clients[0].mismatch(q.providerID,q.modelID,'pi')).toMatchObject({active:g,activity:'Модель используется на другом устройстве'});
  expect(clients[1].mismatch(v.providerID,v.modelID,'pi')?.target).toBe('comfyui');
  await clients[0].warmDraft(v.providerID,v.modelID,'pi');await vi.advanceTimersByTimeAsync(3600);
  expect(clients[1].mismatch(v.providerID,v.modelID,'pi')).toBeUndefined();expect(selects).toEqual([g.modelID,v.modelID]);
 }finally{clients.forEach(c=>c.dispose());vi.useRealTimers();}
});
it('rejects wrong-model ready even if the service is healthy',async()=>{
 const request=vi.fn(async(path:string)=>path==='catalog'?{schema:1,routes}:{...ready,active_model:q.modelID});
 const h=new HubModelServices({identity:async()=>'fixture',request} as unknown as ModelHubTransport);await h.refresh();await expect(h.warmDraft(g.providerID,g.modelID,'pi')).rejects.toThrow(/друг/);expect(h.status(q.providerID,q.modelID,'other','pi')?.phase).toBe('reconnecting');h.dispose();
});
