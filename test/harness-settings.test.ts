// @vitest-environment jsdom
import {it,vi,expect} from 'vitest';
import {createElement,act} from 'react';
import {createRoot} from 'react-dom/client';
const client=vi.hoisted(()=>({settings:vi.fn(),saveHarness:vi.fn()}));
vi.mock('../src/state/store',()=>({store:{client}}));
import {HarnessSettings} from '../src/components/HarnessSettings';

it('saves and resets only the selected model with the original comparison value',async()=>{
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);
  const node=document.createElement('div');document.body.append(node);const root=createRoot(node);
  const target={providerID:'local-qwen',modelID:'qwen38-flash-next'};
  const old={...target,threshold:77,note:'Кратко'};
  client.settings.mockResolvedValue({harnessProfiles:[{...old,modelID:'other',threshold:90},old]});
  client.saveHarness.mockImplementation(async (_t,_before,next)=>({harnessProfiles:next?[next]:[]}));
  const press=async(text:string)=>act(async()=>{Array.from(node.querySelectorAll('button')).find(b=>b.textContent===text)!.click();});
  try{
    await act(async()=>root.render(createElement(HarnessSettings,target)));
    expect(node.querySelector('input')!.value).toBe('77');
    await press('Усиленный профиль');await press('Сохранить профиль');
    expect(client.saveHarness).toHaveBeenCalledWith(target,old,expect.objectContaining({...old,hints:true,review:'guided'}));
    const current=client.saveHarness.mock.calls[0][2];
    await press('Сбросить профиль');
    expect(client.saveHarness).toHaveBeenLastCalledWith(target,current,null);
    expect(node.querySelector('input')!.value).toBe('');expect(node.querySelector('textarea')!.value).toBe('');
    client.saveHarness.mockRejectedValueOnce(new Error('Профиль изменён.'));
    await press('Сохранить профиль');expect(node.querySelector('[role=alert]')?.textContent).toBe('Профиль изменён.');
  }finally{act(()=>root.unmount());node.remove();vi.unstubAllGlobals();}
});
