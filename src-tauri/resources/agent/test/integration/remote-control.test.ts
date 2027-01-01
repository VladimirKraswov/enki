import { expect, it, vi } from "vitest";
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Broker } from "../../src/control/broker.ts";
import { harness } from "../helpers.ts";
import { fauxAssistantMessage } from "../../src/sdk/testing.ts";

function remoteBroker() {
  const queue: Array<Record<string, unknown>> = [];
  const completed: Array<Record<string, unknown>> = [];
  const snapshots: Array<Record<string, unknown>> = [];
  const updateActions: string[] = [];
  let watch: string | null = null;
  const broker: Broker = {
    kind: "supervisor", available: () => true,
    async call<T>(method: string, params: Record<string, unknown>): Promise<T> {
      if (method === "hub.identity") return { scope: "test-hub" } as T;
      if (method === "updates.control") { updateActions.push(String(params.action)); return { nativeVersion: "test", action: params.action } as T; }
      if (method !== "hub.request") throw new Error(`unexpected ${method}`);
      if (params.path === "model-services/catalog") return { schema: 1, routes: [] } as T;
      const body = params.body as Record<string, unknown>;
      if (params.path === "remote/sync") {
        snapshots.push(body);
        const commands = queue.splice(0);
        return { commands, watch } as T;
      }
      if (params.path === "remote/complete") { completed.push(body); return {} as T; }
      throw new Error(`unexpected ${params.path}`);
    },
  };
  return { broker, queue, completed, snapshots, updateActions, watch: (id: string) => { watch = id; } };
}
const wait = async (condition: () => boolean, timeout = 15_000) => {
  const until = Date.now() + timeout;
  while (!condition()) { if (Date.now() > until) throw new Error("remote operation not observed"); await new Promise(r => setTimeout(r, 40)); }
};

it('binds remote answer files to the correct pending question and session',async()=>{
 const remote=remoteBroker(),h=await harness({broker:remote.broker,remoteControl:true});
 try{
  const directory=h.project('mobile-question');
  const create=()=>h.runtime.registry.create({directory,model:h.model()});const a=create(),b=create();
  const reply=h.runtime.interactions.askQuestion({directory,sessionID:a.id,questions:[{question:'Что изменить?',custom:true}]});
  const id=h.runtime.interactions.pendingQuestions(directory)[0].id;
  const payload={id,answers:[['Детали']],fields:[0],attachments:[{type:'file',filename:'notes.txt',mime:'text/plain',url:'data:text/plain;base64,bm90ZXM='}]};
  const send=async(key:string,session:string,fields:number[])=>{
    remote.queue.push({kind:'question.reply.files',id:key,session,payload:{...payload,fields}});
    await wait(()=>remote.completed.some(c=>c.id===key));return remote.completed.find(c=>c.id===key)?.ok;
  };
  expect(await send('wrong-chat',b.id,[0])).toBe(false);
  expect(await send('wrong-field',a.id,[1])).toBe(false);
  expect(await send('answer-file',a.id,[0])).toBe(true);
  const answer=await reply;expect(answer).toMatchObject({answers:[['Детали']]});
  if(!('content' in answer))throw Error('Missing content');
  expect(answer.attachments).toHaveLength(1);expect(JSON.stringify(answer.content)).toContain('notes');
 }finally{await h.stop();}
});

it('LAN relay reads/edits the existing scheduler with stable command receipts and no model turn',async()=>{
 const remote=remoteBroker(),h=await harness({broker:remote.broker,remoteControl:true});
 try{
  const directory=h.project('remote-timer'),session=h.runtime.registry.create({directory,model:h.model()});
  const timer=h.runtime.scheduler.add({directory,sessionID:session.id,title:'Remote timer',prompt:'Original rules',minutes:60,mode:'repeat',model:h.model()});
  remote.queue.push({id:'timer-read',session:session.id,kind:'schedule.read',payload:{id:timer.id}});
  await wait(()=>remote.completed.some(c=>c.id==='timer-read'));
  const read=remote.completed.find(c=>c.id==='timer-read')!;expect(read.ok).toBe(true);
  const command={id:'timer-update',session:session.id,kind:'schedule.update',payload:{id:timer.id,expected:(read.result as any).task.revision,patch:{prompt:'New rules'}}};
  remote.queue.push(command);await wait(()=>remote.completed.some(c=>c.id===command.id));
  expect(remote.completed.find(c=>c.id===command.id)?.ok).toBe(true);const saved=h.runtime.scheduler.list().tasks[0];
  expect(saved.prompt).toBe('New rules');expect(saved.nextAt).toBe(timer.nextAt);
  remote.queue.push(command);await wait(()=>remote.completed.filter(c=>c.id===command.id).length===2);
  expect(h.runtime.scheduler.list().tasks).toEqual([saved]);expect(h.runtime.registry.live(session.id)).toBeUndefined();
 }finally{await h.stop();}
});

it('LAN relay creates a new project with its first chat or an isolated projectless chat, without inference',async()=>{
  const remote=remoteBroker(),h=await harness({broker:remote.broker,remoteControl:true});
  const home=h.project('fixture-home'),mock=vi.spyOn(os,'homedir').mockReturnValue(home);
  try{
    remote.queue.push({id:'remote-new-project',session:null,kind:'session.create',payload:{projectName:'Новый проект',model:h.model()}});
    await wait(()=>remote.completed.some(c=>c.id==='remote-new-project'));
    const first=remote.completed.find(c=>c.id==='remote-new-project')!;expect(first.ok).toBe(true);
    const project=(first.result as any).session;expect(project.directory).toBe(path.join(home,'enki-projects','Новый проект'));
    expect(fs.statSync(project.directory).isDirectory()).toBe(true);
    const outside={id:'remote-projectless-create',session:null,kind:'session.create',payload:{projectless:true,model:h.model()}};
    remote.queue.push(outside);await wait(()=>remote.completed.some(c=>c.id===outside.id));
    const result=remote.completed.find(c=>c.id===outside.id)!;expect(result.ok).toBe(true);
    const session=(result.result as any).session;expect(session.directory.startsWith(h.runtime.paths.chats+path.sep)).toBe(true);
    expect(session.id).not.toBe(project.id);expect(h.runtime.catalog.get(session.id)?.sessionFile).toBeNull();
    remote.queue.push(outside);await wait(()=>remote.completed.filter(c=>c.id===outside.id).length===2);
    expect(h.runtime.catalog.all()).toHaveLength(2);
    await wait(()=>remote.snapshots.some(s=>{const o=s.overview as any;return o.sessions.length===2 && o.projects.includes(project.directory) && !o.projects.includes(session.directory);}));
    remote.queue.push({id:'remote-project-collision',session:null,kind:'session.create',payload:{projectName:'Новый проект',model:h.model()}});
    await wait(()=>remote.completed.some(c=>c.id==='remote-project-collision'));
    expect(remote.completed.find(c=>c.id==='remote-project-collision')?.ok).toBe(false);expect(h.runtime.catalog.all()).toHaveLength(2);
  }finally{mock.mockRestore();await h.stop();}
});

it("LAN relay creates a session and runs its first prompt through the real Runtime", async () => {
  const remote = remoteBroker(), h = await harness({ broker: remote.broker, remoteControl: true });
  try {
    h.scripted.setResponses([fauxAssistantMessage("Hello from remote")]);
    const directory = h.project("remote-create");
    remote.queue.push({ id: "remote-create-1", session: null, kind: "session.create",
      payload: { directory, model: h.model(), prompt: "Say hello from remote" } });
    await wait(() => remote.completed.some(c => c.id === "remote-create-1"));
    const completed = remote.completed.find(c => c.id === "remote-create-1");
    expect(completed?.ok).toBe(true);
    const result = completed?.result as { session: { id: string }; receipt: { id: string } };
    const sessionID = result.session.id;
    expect(h.runtime.catalog.get(sessionID)?.permission).toEqual([{ permission: "*", pattern: "*", action: "allow" }]);
    const receipt = await h.waitReceipt("remote-create-1:prompt", ["completed", "failed", "rejected"]);
    expect(receipt.state).toBe("completed");
    const history = h.runtime.registry.historyPage(h.runtime.catalog.get(sessionID)!, 20).messages;
    expect(history.some(m => m.info.role === "user" && m.parts.some(p => p.text === "Say hello from remote"))).toBe(true);
    expect(history.some(m => m.info.role === "assistant" && m.parts.some(p => p.text?.includes("Hello")))).toBe(true);
    await wait(() => remote.snapshots.some(s => ((s.overview as { sessions: Array<{ id: string }> }).sessions.some(x => x.id === sessionID))));
    const snapshot = remote.snapshots.at(-1)?.overview as { sessions: Array<{ id: string }> };
    expect(snapshot.sessions.some(s => s.id === sessionID)).toBe(true);
  } finally { await h.stop(); }
});

it("LAN relay forwards prepared image and text attachments into the normal prompt pipeline", async () => {
  const remote = remoteBroker(), h = await harness({ broker: remote.broker, remoteControl: true });
  const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
  try {
    const directory = h.project("remote-files");
    const created = await h.request<{ id: string }>("POST", "/sessions", { directory, model: h.model() });
    const sessionID = created.body.id;
    let context = "";
    h.scripted.setResponses([async (c) => { context = JSON.stringify(c.messages); return fauxAssistantMessage("Файлы получены"); }]);
    remote.queue.push({ id: "remote-files-1", session: sessionID, kind: "prompt", payload: {
      text: "Посмотри вложения", model: h.model(), attachments: [
        { filename: "пиксель.png", mime: "image/png", url: `data:image/png;base64,${PNG}` },
        { filename: "заметки.txt", mime: "text/plain", url: `data:text/plain;base64,${Buffer.from("проверка").toString("base64")}` },
      ],
    } });
    expect((await h.waitReceipt("remote-files-1", ["completed", "failed", "rejected"])).state).toBe("completed");
    expect(context).toContain(PNG);
    expect(context).toContain("проверка");
    const history = h.runtime.registry.historyPage(h.runtime.catalog.get(sessionID)!, 20).messages;
    const user = history.find(message => message.info.role === "user")!;
    expect(user.parts.filter(part => part.type === "file").map(part => part.mime)).toEqual(["text/plain", "image/png"]);
    expect(user.parts.filter(part => part.type === "file").map(part => part.filename)).toEqual(["заметки.txt", "изображение"]);
    remote.queue.push({ id: "remote-files-2", session: sessionID, kind: "prompt", payload: {
      text: "", model: h.model(), attachments: Array.from({ length: 7 }, () => ({ filename: "x.txt", mime: "text/plain", url: "data:text/plain;base64,QQ==" })),
    } });
    await wait(() => remote.completed.some(c => c.id === "remote-files-2"));
    expect(remote.completed.find(c => c.id === "remote-files-2")?.ok).toBe(false);
  } finally { await h.stop(); }
});

it("LAN relay watches history and sends prompts, model changes and settings without another executor", async () => {
  const remote = remoteBroker(), h = await harness({ broker: remote.broker, remoteControl: true });
  try {
    h.scripted.setResponses([fauxAssistantMessage("Remote answer")]);
    const directory = h.project("remote-existing");
    const created = await h.request<{ id: string }>("POST", "/sessions", { directory, model: h.model() });
    const sessionID = created.body.id;
    expect(h.runtime.catalog.get(sessionID)?.permission).toEqual([{ permission: "*", pattern: "*", action: "allow" }]);
    const restricted = await h.request<{ id: string }>("POST", "/sessions", { directory, permission: [{ permission: "*", pattern: "*", action: "ask" }] });
    expect(h.runtime.catalog.get(restricted.body.id)?.permission).toEqual([{ permission: "*", pattern: "*", action: "ask" }]);
    remote.watch(sessionID);
    remote.queue.push({ id: "remote-prompt-1", session: sessionID, kind: "prompt", payload: { text: "Remote prompt", model: h.model() } });
    const receipt = await h.waitReceipt("remote-prompt-1", ["completed", "failed", "rejected"]);
    expect(receipt.state).toBe("completed");
    await wait(() => remote.snapshots.some(s => (s.detail as { messages?: unknown[] } | undefined)?.messages?.length));
    const detail = remote.snapshots.map(s => s.detail).filter(Boolean).at(-1) as { messages: Array<{ info: { role: string } }> };
    expect(detail.messages.some(m => m.info.role === "assistant")).toBe(true);
    remote.queue.push({ id: "remote-model-1", session: sessionID, kind: "model.set", payload: { model: h.model("medium") } });
    await h.waitReceipt("remote-model-1", ["completed"]);
    expect(h.runtime.catalog.get(sessionID)?.model?.modelID).toBe(h.model("medium").modelID);
    expect(h.runtime.catalog.get(sessionID)?.selectionRevision).toBe(1);
    expect(h.runtime.catalog.list(h.runtime.catalog.get(sessionID)!.directory).find(s=>s.id===sessionID)?.selectionRevision).toBe(1);
    expect(h.runtime.catalog.get(sessionID)?.model).not.toHaveProperty('selectionRevision');
    remote.queue.push({ id: "remote-settings-1", session: null, kind: "settings.update", payload: { patch: { browserEnabled: true, defaultPolicy: "read" } } });
    await wait(() => remote.completed.some(c => c.id === "remote-settings-1"));
    expect(h.runtime.settings().browserEnabled).toBe(true);
    expect(h.runtime.settings().defaultPolicy).toBe("read");
    remote.queue.push({ id: "remote-invalid-1", session: sessionID, kind: "prompt", payload: { text: "", model: h.model() } });
    await wait(() => remote.completed.some(c => c.id === "remote-invalid-1"));
    expect(remote.completed.find(c => c.id === "remote-invalid-1")?.ok).toBe(false);
    for (const action of ["check", "prepare", "apply"]) {
      const id = `remote-update-${action}`;
      remote.queue.push({ id, session: null, kind: `update.${action}`, payload: {} });
      await wait(() => remote.completed.some(c => c.id === id));
      expect(remote.completed.find(c => c.id === id)?.ok).toBe(true);
    }
    // Update diagnostics are explicit-only: they must never gate session sync.
    expect(remote.updateActions).toEqual(expect.arrayContaining(["check", "prepare", "apply"]));
    expect(remote.updateActions).not.toContain("status");
  } finally { await h.stop(); }
});
