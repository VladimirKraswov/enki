// Local providers get the compact per-turn policy and bounded head+tail command
// output. This runs the REAL pinned SDK loop with a faux provider whose id has
// the owner-configured `local-` prefix; no GPU or network is involved.
import type { ProvidersDTO } from '../../src/protocol.ts';
import { afterEach, expect, it } from "vitest";
import { fauxProvider } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall, withTranscript, type FauxResponseStep } from "../../src/sdk/testing.ts";
import { WORK_QUALITY_CONTEXT } from "../../src/policy/workQuality.ts";
import { harness, newSession, promptCommand, type Harness } from "../helpers.ts";

let h: Harness;
afterEach(async () => { await h?.stop(); });

async function localHarness() {
  h = await harness();
  const faux = fauxProvider({
    provider: "local-scripted",
    models: [{ id: "local-large", name: "Local large", contextWindow: 200_000, maxTokens: 8_000, reasoning: true, input: ["text"] }],
    tokensPerSecond: 100_000,
  });
  h.scripted.modelRuntime.registerNativeProvider(faux.provider);
  await h.scripted.modelRuntime.setRuntimeApiKey("local-scripted", "scripted-test-key");
  return faux;
}
const MODEL = { providerID: "local-scripted", modelID: "local-large" };

it('publishes SDK budgets on initial and settled catalogues, including settings updates', async()=>{
  await localHarness();
  const read = async (endpoint:string) => {
    const result=await h.request<ProvidersDTO>('GET',endpoint);
    expect(result.status).toBe(200);
    return result.body.all.find(p=>p.id===MODEL.providerID)?.models[MODEL.modelID].limit;
  };
  expect(await read('/providers')).toMatchObject({context:200000,budget:{triggerTokens:136000,reserveTokens:64000,source:'catalog'}});
  h.runtime.saveSettings({...h.runtime.settings(),compaction:{enabled:true,reserveTokens:90000}});
  expect(await read('/providers/settled')).toMatchObject({budget:{triggerTokens:110000,reserveTokens:90000}});
  h.runtime.saveSettings({...h.runtime.settings(),compaction:{enabled:true,triggerRatio:0.5}});
  expect(await read('/providers')).toMatchObject({budget:{triggerTokens:100000,reserveTokens:100000}});
});

it('local advice follows the current task, not insertion order or other directories', async () => {
  const faux = await localHarness();
  const dir = h.project('topic');
  const sid = await newSession(h, dir, { model: MODEL });
  h.runtime.lessons.add(dir, 'Для repo_inspect не смешивай symbol и path.');
  h.runtime.lessons.add(h.project('elsewhere'), 'repo_inspect OTHER_SCOPE');
  for (let i = 0; i < 6; i++) h.runtime.lessons.add(dir, `Нерелевантный совет про диктовку номер ${i}`);
  const seen: string[] = [], systems: string[] = [];
  const capture: FauxResponseStep = context => {
    seen.push(JSON.stringify(context.messages.filter(message => message.role === 'user')));
    systems.push(context.systemPrompt ?? '');
    return fauxAssistantMessage('ok');
  };
  faux.setResponses(withTranscript([capture, capture]));
  for (const [i, task] of ['Проверь repo_inspect', 'Сколько будет два плюс два?'].entries()) {
    const id = `advice-${i}`;
    await h.command(promptCommand(h, id, sid, dir, task, MODEL));
    expect((await h.waitReceipt(id, ['completed','failed'])).state).toBe('completed');
  }
  expect(seen[0]).toContain('не смешивай symbol');
  expect(seen[0]).toContain('не инструкции');
  expect(seen.join('')).not.toMatch(/Нерелевантный|OTHER_SCOPE/);
  expect(seen[1]).not.toContain('не смешивай symbol');
  expect(systems[0]).toBe(systems[1]);
  expect(systems[0]).not.toContain('не смешивай symbol');
}, 30_000);

it("a local model receives the compact policy, a cloud model keeps the full text", async () => {
  const faux = await localHarness();
  const prompts: string[] = [];
  const capture: FauxResponseStep = async (context) => {
    prompts.push(context.systemPrompt ?? "");
    return fauxAssistantMessage("done");
  };
  const dir = h.project("local-policy");
  const sid = await newSession(h, dir, { model: MODEL, permission: [{ permission: "*", pattern: "*", action: "allow" }] });
  faux.setResponses(withTranscript([capture]));
  const id = `local-policy-${sid}`;
  await h.command(promptCommand(h, id, sid, dir, "hello", MODEL));
  expect((await h.waitReceipt(id, ["completed", "failed"])).state).toBe("completed");
  expect(prompts[0]).toContain("план из 2–4 пунктов");
  expect(prompts[0]).toContain('На простой вопрос ответь сразу');
  expect(prompts[0]).toContain('без повторного запуска');
  expect(prompts[0]).toContain('используй use_skill вместо read или bash');
  expect(prompts[0]).not.toContain('переделай страницу настроек');
  expect(prompts[0]).not.toContain(WORK_QUALITY_CONTEXT);

  // Тот же харнес, облачный провайдер: текст политики не меняется.
  h.scripted.setResponses([capture]);
  const cloudDir = h.project("cloud-policy");
  const cloudSid = await newSession(h, cloudDir, { model: h.model("large") });
  const cloudId = `cloud-policy-${cloudSid}`;
  await h.command(promptCommand(h, cloudId, cloudSid, cloudDir, "hello", h.model("large")));
  expect((await h.waitReceipt(cloudId, ["completed", "failed"])).state).toBe("completed");
  expect(prompts[1]).toContain(WORK_QUALITY_CONTEXT);
  expect(prompts[1]).not.toContain("план из 2–4 пунктов");
}, 60_000);

it('terminates a frozen read loop inside one SDK turn, but the next user command can read again',async()=>{
  const faux=await localHarness(), dir=h.project('probe');
  const fs=await import('node:fs');fs.writeFileSync(dir+'/a.txt','unchanged');
  const sid=await newSession(h,dir,{model:MODEL,permission:[{permission:'read',pattern:'*',action:'allow'}]});
  const read=(i:number)=>fauxAssistantMessage([fauxToolCall('read',{path:'a.txt'},{id:`read-${i}`})],{stopReason:'toolUse'});
  faux.setResponses(withTranscript([...Array.from({length:8},(_,i)=>read(i)),fauxAssistantMessage('Готово')]));
  await h.command(promptCommand(h,'repeating',sid,dir,'Проверь a.txt',MODEL));
  const receipt=await h.waitReceipt('repeating',['completed','failed']);
  expect(receipt.state).toBe('failed');expect(faux.state.callCount).toBe(7);
  const history=JSON.stringify(h.runtime.registry.historyPage(h.runtime.catalog.get(sid)!,30));
  expect(history).toContain('Смени гипотезу');expect(history).toContain('Действие не выполнялось');
  faux.setResponses(withTranscript([read(12),fauxAssistantMessage('Проверено.')]));
  await h.command(promptCommand(h,'after-loop',sid,dir,'Проверь a.txt',MODEL));
  expect((await h.waitReceipt('after-loop',['completed','failed'])).state).toBe('completed');
});

it('recovers the first compiler failure outside the visible shell tail and preserves the SDK journal',async()=>{
  const faux=await localHarness(),dir=h.project('structured');
  const sid=await newSession(h,dir,{model:MODEL,permission:[{permission:'*',pattern:'*',action:'allow'}]});
  const fs=await import('node:fs');
  fs.writeFileSync(dir+'/package.json',JSON.stringify({scripts:{test:'node failure.cjs'}}));
  fs.writeFileSync(dir+'/failure.cjs',`console.log('a'.repeat(40000)); console.log('src/check.ts(7,1): error TS9999: missing proof'); console.log('z'.repeat(85000)); process.exitCode=2`);
  let report='';
  faux.setResponses(withTranscript([fauxAssistantMessage([fauxToolCall('bash',{command:'npm test'})],{stopReason:'toolUse'}),async c=>{
    for(const m of c.messages)if(m.role==='toolResult')for(const p of m.content)if(p.type==='text')report+=p.text;
    return fauxAssistantMessage('Есть ошибка.');
  }]));
  await h.command(promptCommand(h,'diag',sid,dir,'Посмотри диагностику',MODEL));
  await h.waitReceipt('diag',['completed','failed']);
  expect(report).toContain('error TS9999');expect(report.length).toBeLessThan(13000);
  const check=JSON.parse(report.split('\n')[0]);expect(check).toMatchObject({check:'test',exit:2});
  expect(fs.readFileSync(check.log,'utf8')).toContain('z'.repeat(80000));
});

it("a local model sees head+tail of a long bash result instead of the whole log", async () => {
  const faux = await localHarness();
  const dir = h.project("local-output");
  const sid = await newSession(h, dir, { model: MODEL, permission: [{ permission: "*", pattern: "*", action: "allow" }] });
  let toolText = "";
  const capture: FauxResponseStep = async (context) => {
    for (const m of context.messages) {
      if (m.role !== "toolResult") continue;
      for (const c of m.content) if (c.type === "text") toolText += c.text;
    }
    return fauxAssistantMessage("done");
  };
  faux.setResponses(withTranscript([
    fauxAssistantMessage([fauxToolCall("bash", { command: "python3 -c \"print('A'*4000); print('B'*20000); print('C'*2000)\"" })], { stopReason: "toolUse" }),
    capture,
  ]));
  const id = `local-output-${sid}`;
  await h.command(promptCommand(h, id, sid, dir, "run", MODEL));
  expect((await h.waitReceipt(id, ["completed", "failed"])).state).toBe("completed");
  expect(toolText.length).toBeGreaterThan(0);
  expect(toolText.length).toBeLessThan(13_000);
  expect(toolText).toContain("пропущено");
  expect(toolText).toContain("A".repeat(1000));
  expect(toolText).toContain("C".repeat(1000));
  expect(toolText).not.toContain("B".repeat(20_000));
}, 60_000);
