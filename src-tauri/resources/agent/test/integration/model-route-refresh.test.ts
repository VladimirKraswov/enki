import {expect, it, vi} from 'vitest';
import {fauxAssistantMessage} from '../../src/sdk/testing.ts';
import {gate, harness, newSession, promptCommand} from '../helpers.ts';

it('a changed endpoint applies to the next turn, never interrupting an open stream or losing history', async () => {
  const h = await harness(), started = gate(), release = gate();
  const dir = h.project('endpoint'), sid = await newSession(h, dir);
  const model = h.model(), rt = h.scripted.modelRuntime, get = rt.getModel.bind(rt);
  const before = get(model.providerID, model.modelID)!;
  const after = {...before, baseUrl:'http://127.0.0.1:19777/v1'};
  let preserved = false;
  try {
    h.scripted.setResponses([async () => { started.open(); await release.wait; return fauxAssistantMessage('first-result-183'); },
      context => { preserved = JSON.stringify(context.messages).includes('first-result-183'); return fauxAssistantMessage('second'); }]);
    await h.command(promptCommand(h,'route-a',sid,dir,'first'));
    await started.wait;
    const initial = h.runtime.registry.live(sid)!;
    vi.spyOn(rt,'getModel').mockImplementation((provider,id) => provider===model.providerID && id===model.modelID ? after : get(provider,id));
    expect(await h.runtime.registry.worker(sid)).toBe(initial);
    release.open(); await h.waitReceipt('route-a',['completed']);
    await h.command(promptCommand(h,'route-b',sid,dir,'second'));
    await h.waitReceipt('route-b',['completed']);
    const reopened = h.runtime.registry.live(sid)!;
    expect(reopened === initial).toBe(false);
    expect(await h.runtime.registry.worker(sid) === reopened).toBe(true);
    expect(preserved).toBe(true);
    expect(h.scripted.calls()).toBe(2);
  } finally { release.open(); vi.restoreAllMocks(); await h.stop(); }
});

it('two sibling chats finish while a third waits for the summary provider',async()=>{
  const h=await harness(), started=gate(), release=gate();
  try {
    h.runtime.saveSettings({...h.runtime.settings(),compaction:{enabled:false,reserveTokens:180000,keepRecentTokens:64}});
    const dir=h.project('parallel'), a=await newSession(h,dir), b=await newSession(h,dir), c=await newSession(h,dir);
    h.scripted.setResponses([fauxAssistantMessage('seed answer '.repeat(50)),async()=>{
      started.open();await release.wait;return fauxAssistantMessage('summary');
    },fauxAssistantMessage('peer one'),fauxAssistantMessage('peer two')]);
    await h.command(promptCommand(h,'seed',a,dir,'history '.repeat(12000)));
    await h.waitReceipt('seed',['completed']);
    h.runtime.saveSettings({...h.runtime.settings(),compaction:{enabled:true,reserveTokens:180000,keepRecentTokens:64}});
    await h.command({id:'summary',kind:'compact',sessionID:a,directory:dir,payload:{}});
    await started.wait;
    await Promise.all([b,c].map(async sid=>{
      await h.command(promptCommand(h,'peer-'+sid,sid,dir,'hello'));
      await h.waitReceipt('peer-'+sid,['completed'],5000);
    }));
    expect(h.runtime.dispatcher.inFlight(a)).toBe(true);
    release.open();await h.waitReceipt('summary',['completed']);
    expect(h.scripted.calls()).toBe(4);
  } finally {release.open();await h.stop();}
});
