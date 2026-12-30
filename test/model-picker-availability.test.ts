import { expect, it } from "vitest";
import { availablePickerModels, chatPickerSections, MODEL_SECTIONS, withCurrentSelection } from "../src/models/picker";
import type { ProviderInfo } from "../src/api/types";

it("shows owned unloaded GPUs first, paid entitlements next and confirmed free models last", () => {
  const providers: ProviderInfo[] = [
    { id: "unconfigured", models: { nova: { id: "nova", providerID: "unconfigured" } } },
    { id: "router", models: {
      free: { id: "free", providerID: "router", access: { state: "available", kind: "free" } },
      unknown: { id: "unknown", providerID: "router" },
      denied: { id: "denied", providerID: "router", access: { state: "unavailable", kind: "paid" } },
    } },
    { id: "deepseek", models: { flash: { id: "flash", providerID: "deepseek", access: { state: "available", kind: "paid" } } } },
    { id: "my-gpu", models: { unloaded: { id: "unloaded", providerID: "my-gpu" } } },
    { id: "subscription", models: { included: { id: "included", providerID: "subscription", access: { state: "available", kind: "subscription" } } } },
  ];
  const result = availablePickerModels(providers, ["router", "deepseek", "subscription"], p => p === "my-gpu");
  expect(result.map(m => m.modelID)).toEqual(["unloaded", "flash", "included", "free"]);
  expect(result.map(m => m.section)).toEqual([MODEL_SECTIONS.local, MODEL_SECTIONS.paid, MODEL_SECTIONS.paid, MODEL_SECTIONS.free]);
  expect(result.find(m => m.modelID === "included")?.detail).toContain("подписке");
});

it('separates physical GPUs and proxy, keeps DeepSeek diagnostic rows out of runnable choices',()=>{
  const providers:ProviderInfo[] = [
    {id:'kz-codex',models:{dev:{id:'dev',providerID:'kz-codex',access:{state:'available',kind:'local'}}}},
    {id:'deepseek',models:{'deepseek-flash':{id:'deepseek-flash',providerID:'deepseek',access:{state:'unavailable',reason:'Нет доступных средств'}},'deepseek-v4-pro':{id:'deepseek-v4-pro',providerID:'deepseek',access:{state:'unknown'}}}},
    ...[['local-glimmer','muse-glimmer-1.5-30b-nvfp4'],['local-qwen','qwen38-flash-next'],['local-qwen4','qwen4-35b-a3b']].map(([providerID,id])=>({id:providerID,models:{[id]:{id,providerID}}}))
  ];
  const ids=providers.map(p=>p.id), runnable=availablePickerModels(providers,ids,p=>p.startsWith('local-'));
  expect(runnable).toHaveLength(4);
  const menu=chatPickerSections(runnable,providers,ids);
  expect(chatPickerSections([{providerID:'local-qwen4',modelID:'cad-engineer',label:'CAD-инженер',detail:''}],[],[])[0].section).toBe('Локальные · Tesla V100');
  expect(menu.map(m=>m.section)).toEqual(['Локальные · RTX 5090','Локальные · RTX 5090','Локальные · Tesla V100','DeepSeek','DeepSeek','Codex · прокси']);
  expect(menu[3]).toMatchObject({disabled:true,detail:'Нет доступных средств'});
  expect(menu[4].disabled).toBe(true);expect(menu[5].detail).not.toContain('оборудование');
  expect(withCurrentSelection(menu,providers,menu[3])).toHaveLength(6);
  expect(chatPickerSections(runnable,providers,[]).some(m=>m.providerID==='deepseek')).toBe(false);
  providers[1].models['deepseek-flash'].access={state:'available',kind:'paid'};
  const refreshed=chatPickerSections(availablePickerModels(providers,ids,p=>p.startsWith('local-')),providers,ids);
  expect(refreshed.filter(m=>m.modelID==='deepseek-flash')).toHaveLength(1);
  expect(refreshed.find(m=>m.modelID==='deepseek-flash')?.disabled).toBeFalsy();
});

it('groups the Hub Grok relay as an xAI subscription, not a local GPU',()=>{
  const providerID='hub-grok',id='grok-4.7';
  const providers:ProviderInfo[]=[{id:providerID,models:{[id]:{id,providerID,access:{state:'available',kind:'subscription'}}}}];
  const choices=availablePickerModels(providers,[providerID],()=>false);
  expect(chatPickerSections(choices,providers,[providerID])).toMatchObject([{section:'Grok · xAI',detail:'Доступ по подписке'}]);
});

it("revoking a key hides even previously available cloud models without modifying source data", () => {
  const provider: ProviderInfo = { id: "cloud", models: { m: { id: "m", providerID: "cloud", access: { state: "available", kind: "paid" } } } };
  const before = JSON.stringify(provider);
  expect(availablePickerModels([provider], [], () => false)).toEqual([]);
  expect(JSON.stringify(provider)).toBe(before);
});

it("keeps the selected working model visible after a transient access refresh", () => {
  const providers: ProviderInfo[] = [{ id: "kimi", name: "Kimi", models: {
    pro: { id: "pro", providerID: "kimi", name: "Kimi K3.1 Pro", access: { state: "unknown" } },
  } }];
  const listed = availablePickerModels(providers, [], () => false);
  expect(listed).toEqual([]);
  const result = withCurrentSelection(listed, providers, { providerID: "kimi", modelID: "pro" });
  expect(result).toHaveLength(1);
  expect(result[0]).toMatchObject({ label: "Kimi K3.1 Pro", section: "Текущая модель" });
  expect(result[0].detail).toContain("выбор чата сохранён");
  expect(withCurrentSelection(result, providers, { providerID: "kimi", modelID: "pro" })).toBe(result);
});

it("does not duplicate a confirmed selected model and tolerates an absent catalog entry", () => {
  const listed = availablePickerModels([{ id: "router", models: {
    free: { id: "free", providerID: "router", access: { state: "available", kind: "free" } },
  } }], ["router"], () => false);
  expect(withCurrentSelection(listed, [], { providerID: "router", modelID: "free" })).toEqual(listed);
  const absent = withCurrentSelection([], [], { providerID: "gone", modelID: "old-model" });
  expect(absent[0]).toMatchObject({ providerID: "gone", modelID: "old-model", label: "old-model" });
});
