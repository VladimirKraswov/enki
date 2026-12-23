import {afterEach, expect, it, vi} from 'vitest';
import {relevantIds} from '../../src/policy/lesson-selection.ts';
import {attachShared, SHARED_MCP_EXTENSION, type SharedPool} from '../../../shared/pi-extension.ts';
import type {SharedRegistry} from '../../../shared/registry.mjs';
import {fauxAssistantMessage, fauxToolCall} from '../../src/sdk/testing.ts';
import {harness, newSession, promptCommand, type Harness} from '../helpers.ts';

let h: Harness | undefined;
afterEach(async () => {await h?.stop(); h = undefined;});

it('preloads a requested MCP before inference, hides it and reconnects in the same worker',async()=>{
 const configured={id:'blender',name:'Fixture',purpose:'3D',onDemand:true,enabled:true};
 const release=vi.fn(),call=vi.fn(async()=>({content:[{type:'text',text:'fixture-ok'}]}));
 const acquire=vi.fn<SharedPool['acquire']>().mockImplementation(async()=>({connection:{tools:async()=>[{name:'status',inputSchema:{type:'object'}}],call},release}));
 h=await harness({extraExtensions:()=>[{name:SHARED_MCP_EXTENSION,factory:pi=>attachShared(pi,{requested:()=>['blender'],registry:async()=>({sources:[],servers:[configured]}),scope:{registryKey:'global',command:'/test'},pool:{acquire},reserved:()=>pi.getAllTools().map(t=>t.name),report:()=>{}})}]});
 const dir=h.project('dynamic'),sid=await newSession(h,dir,{permission:[{permission:'*',pattern:'*',action:'allow'}]});
 const change=(action:string)=>fauxAssistantMessage([fauxToolCall('connect_mcp',{id:'blender',action})],{stopReason:'toolUse'});
 const seen:boolean[]=[];
 h.scripted.setResponses([async c=>{seen.push(c.tools.some(t=>t.name==='mesh_blender_status'));return change('disconnect');},
 async c=>{seen.push(c.tools.some(t=>t.name==='mesh_blender_status'));return change('connect');},
 async c=>{seen.push(c.tools.some(t=>t.name==='mesh_blender_status'));return fauxAssistantMessage([fauxToolCall('mesh_blender_status',{})],{stopReason:'toolUse'});},fauxAssistantMessage('OK')]);
 await h.command(promptCommand(h,'dynamic',sid,dir,'Проверка MCP'));expect((await h.waitReceipt('dynamic',['completed','failed'])).state).toBe('completed');
 expect(seen).toEqual([true,false,true]);expect(acquire).toHaveBeenCalledTimes(2);expect(call).toHaveBeenCalledOnce();expect(release).toHaveBeenCalledOnce();await h.stop();expect(release).toHaveBeenCalledTimes(2);
});
it('keeps tools out of unrelated turns and connects once on demand through the real SDK without executing a tool', async () => {
  const configured = {id:'site', name:'Публичный каталог', purpose:'Найти документ в публичном каталоге', onDemand:true, enabled:true};
  const registry: SharedRegistry = {sources:[],servers:[configured,{...configured,id:'forbidden',enabled:false}]};
  const released = vi.fn(), call = vi.fn(async () => ({content:[{type:'text',text:'found'}]}));
  const tools = vi.fn(async () => [{ name:'lookup', inputSchema:{type:'object'} }]);
  const acquire = vi.fn<SharedPool['acquire']>().mockResolvedValue({connection:{tools, call},release:released});
  h = await harness({extraExtensions:() => [{name:SHARED_MCP_EXTENSION,factory: pi => attachShared(pi,{recommend:(items,prompt)=>relevantIds(prompt,items),registry:async()=>registry,scope:{registryKey:'global',command:'/fixture'},pool:{acquire},report:()=>{},reserved:()=>pi.getAllTools().map(t=>t.name)})}]});
  const dir = h.project('mcp-auto');
  const sid = await newSession(h,dir,{permission:[{permission:'*',pattern:'*',action:'allow'}]});
  const send = async (id:string, prompt:string) => {
    await h!.command(promptCommand(h!,id,sid,dir,prompt));
    expect((await h!.waitReceipt(id,['completed','failed'])).state).toBe('completed');
  };
  h.scripted.setResponses([async context=>{
    expect(context.systemPrompt).toContain(configured.purpose);
    expect(context.systemPrompt).not.toContain('"candidate":true');
    expect(context.systemPrompt).not.toContain('forbidden');
    expect(context.tools?.map(t=>t.name)).not.toContain('mesh_site_lookup');
    return fauxAssistantMessage('Это простой вопрос.');
  }]);
  await send('simple','Сколько будет 2 + 2?');
  expect(acquire).not.toHaveBeenCalled();
  h.scripted.setResponses([
    async context=>{
      expect(context.systemPrompt).toContain('"candidate":true');
      expect(acquire).not.toHaveBeenCalled();
      return fauxAssistantMessage([fauxToolCall('connect_mcp',{id:'site'},{id:'select-site'}),fauxToolCall('connect_mcp',{id:'site'},{id:'same-site'}),fauxToolCall('connect_mcp',{id:'forbidden'},{id:'no-site'})],{stopReason:'toolUse'});
    },
    async context=>{
      expect(context.tools?.map(t=>t.name)).toContain('mesh_site_lookup');
      return fauxAssistantMessage('Сервис подключён.');
    },
  ]);
  await send('specific','Найди публичный документ в каталоге.');
  expect(acquire).toHaveBeenCalledOnce(); expect(tools).toHaveBeenCalledOnce(); expect(call).not.toHaveBeenCalled();
  const history = await h.request<{messages:Array<{parts:Array<{callID:string;state:unknown}>}>}>('GET',`/sessions/${sid}/messages`);
  const parts = history.body.messages.flatMap(m=>m.parts);
  expect(parts.find(p=>p.callID==='select-site')?.state).toMatchObject({status:'completed',metadata:{enkiMcp:{id:'site',title:configured.name,tools:1}}});
  expect(parts.find(p=>p.callID==='no-site')?.state).toMatchObject({status:'error'});
  configured.enabled=false;
  h.scripted.setResponses([fauxAssistantMessage([fauxToolCall('mesh_site_lookup',{},{id:'revoked'})],{stopReason:'toolUse'}),fauxAssistantMessage('Сервис выключен.')]);
  await send('revocation','Проверь выключенный каталог.');
  expect(call).not.toHaveBeenCalled();
  const revoked = await h.request<{messages:Array<{parts:Array<{callID:string;state:unknown}>}>}>('GET',`/sessions/${sid}/messages`);
  expect(revoked.body.messages.flatMap(m=>m.parts).find(p=>p.callID==='revoked')?.state).toMatchObject({status:'error'});
  await h.stop(); h = undefined;
  expect(released).toHaveBeenCalledOnce();
});
