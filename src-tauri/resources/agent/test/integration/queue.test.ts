// Runtime-owned durable queue: items survive restart, drain in the user's
// order after each settled turn, can be reordered, steered into the running
// turn, stopped and resumed; fatal errors pause, recoverable ones continue.
import { afterEach, expect, it } from "vitest";
import { fauxAssistantMessage } from "../../src/sdk/testing.ts";
import { gate, harness, newSession, promptCommand, stream, type Harness } from "../helpers.ts";
import { scriptedRuntime } from "../../src/sdk/testing.ts";
import path from "node:path";

let h: Harness;
afterEach(async () => { await h?.stop(); });

const userTexts = async (h: Harness, sid: string) => {
  const history = await h.request<{ messages: Array<{ info: { role: string }; parts: Array<{ type: string; text?: string }> }> }>("GET", `/sessions/${sid}/messages`);
  return history.body.messages.filter((m) => m.info.role === "user").map((m) => m.parts.filter((p) => p.type === "text").map((p) => p.text).join(""));
};

it("drains in reordered order after the running turn settles", async () => {
  h = await harness();
  const dir = h.project("order");
  const sid = await newSession(h, dir);
  const hold = gate();
  h.scripted.setResponses([async () => { await hold.wait; return fauxAssistantMessage("first done"); }, fauxAssistantMessage("b done"), fauxAssistantMessage("a done")]);
  await h.command(promptCommand(h, "cmd-first", sid, dir, "first"));
  await h.waitReceipt("cmd-first", ["running"]);
  for (const id of ["item-a", "item-b"]) {
    const queued = await h.request<{ items: unknown[] }>("POST", `/sessions/${sid}/queue`, { id, text: id === "item-a" ? "A" : "B", model: h.model() });
    expect(queued.status).toBe(200);
  }
  // Re-enqueue with the same id after a lost response: still two items.
  expect((await h.request<{ items: unknown[] }>("POST", `/sessions/${sid}/queue`, { id: "item-a", text: "A", model: h.model() })).body.items).toHaveLength(2);
  const reordered = await h.request<{ items: Array<{ id: string }> }>("POST", `/sessions/${sid}/queue/reorder`, { id: "item-b", before: "item-a" });
  expect(reordered.body.items.map((i) => i.id)).toEqual(["item-b", "item-a"]);
  hold.open();
  for (let i = 0; i < 200 && (await h.request<{ items: unknown[] }>("GET", `/sessions/${sid}/queue`)).body.items.length; i++) await new Promise((r) => setTimeout(r, 25));
  await new Promise((r) => setTimeout(r, 300));
  expect(await userTexts(h, sid)).toEqual(["first", "B", "A"]);
});

// Remainder review: queue item ids are global; item routes must stay inside the scoped chat.
it("a queue item can be edited, removed, steered or acknowledged only through its own chat", async () => {
  h = await harness();
  const dir = h.project("queue-scope");
  const owner = await newSession(h, dir), other = await newSession(h, dir);
  const hold = gate();
  h.scripted.setResponses([async () => { await hold.wait; return fauxAssistantMessage("busy"); }, fauxAssistantMessage("later")]);
  await h.command(promptCommand(h, "scope-busy", owner, dir, "busy"));
  await h.waitReceipt("scope-busy", ["running"]);
  expect((await h.request("POST", `/sessions/${owner}/queue`, { id: "scoped-item", text: "mine", model: h.model() })).status).toBe(200);
  expect((await h.request("PATCH", `/sessions/${other}/queue/scoped-item`, { text: "hijacked" })).status).toBe(409);
  expect((await h.request("DELETE", `/sessions/${other}/queue/scoped-item`)).status).toBe(409);
  expect((await h.request("POST", `/sessions/${other}/queue/scoped-item/steer`, {})).status).toBe(409);
  expect((await h.request("POST", `/sessions/${other}/queue/scoped-item/acknowledge`, { action: "drop" })).status).toBe(409);
  const kept = await h.request<{ items: Array<{ id: string; text: string }> }>("GET", `/sessions/${owner}/queue`);
  expect(kept.body.items).toEqual([expect.objectContaining({ id: "scoped-item", text: "mine" })]);
  // The owning chat still manages it normally.
  expect((await h.request("PATCH", `/sessions/${owner}/queue/scoped-item`, { text: "edited" })).status).toBe(200);
  expect((await h.request("DELETE", `/sessions/${owner}/queue/scoped-item`)).status).toBe(200);
  expect(h.runtime.queue.hasWork(owner)).toBe(false);
  hold.open();
  await h.waitReceipt("scope-busy", ["completed", "failed"]);
});

it("Stop disarms and keeps queued items; resume continues; steering targets the running turn", async () => {
  h = await harness();
  const dir = h.project("stop");
  const sid = await newSession(h, dir);
  const hold = gate();
  h.scripted.setResponses([async () => { await hold.wait; return fauxAssistantMessage("interrupted"); }]);
  await h.command(promptCommand(h, "cmd-run", sid, dir, "work"));
  await h.waitReceipt("cmd-run", ["running"]);
  await h.request("POST", `/sessions/${sid}/queue`, { id: "later", text: "later", model: h.model() });
  // abort() waits for the turn to become idle; the scripted provider releases
  // its response only after the gate opens, as a slow model would.
  const stopping = h.request("POST", `/sessions/${sid}/stop`, {});
  await new Promise((r) => setTimeout(r, 50));
  hold.open();
  expect((await stopping).status).toBe(200);
  await h.waitReceipt("cmd-run", ["cancelled", "completed", "failed"]);
  const state = await h.request<{ armed: boolean; items: Array<{ id: string; state: string }> }>("GET", `/sessions/${sid}/queue`);
  expect(state.body.armed).toBe(false);
  expect(state.body.items.map((i) => i.id)).toEqual(["later"]);
  h.scripted.setResponses([fauxAssistantMessage("later done")]);
  await h.request("POST", `/sessions/${sid}/queue/resume`, {});
  for (let i = 0; i < 200 && (await h.request<{ items: unknown[] }>("GET", `/sessions/${sid}/queue`)).body.items.length; i++) await new Promise((r) => setTimeout(r, 25));
  expect((await userTexts(h, sid)).at(-1)).toBe("later");
});

it('manual steering returns SDK acceptance before the busy turn ends and never queues a late correction',async()=>{
  h=await harness();const dir=h.project('direct'),sid=await newSession(h,dir),hold=gate();
  h.scripted.setResponses([async()=>{await hold.wait;return fauxAssistantMessage('first');},fauxAssistantMessage('updated')]);
  const send=(id:string)=>h.request<{state:string}>('POST','/commands',{id,kind:'steer',sessionID:sid,directory:dir,payload:{source:'manual',model:h.model(),parts:[{type:'text',text:'change this'}]}});
  await h.command(promptCommand(h,'direct-base',sid,dir,'start'));await h.waitReceipt('direct-base',['running']);
  try{
    expect((await send('direct-now')).body.state).toBe('running');
    expect(h.runtime.queue.state(sid).items).toHaveLength(0);
    expect(h.runtime.queue.state(sid).corrections).toEqual([expect.objectContaining({id:'direct-now',text:'change this'})]);
  }finally{hold.open();}
  await h.waitReceipt('direct-base',['completed']);
  expect((await send('late')).body.state).toBe('rejected');
  expect(h.runtime.queue.state(sid).items).toHaveLength(0);
});
it('cancels only the correction, keeps the base running and executes the next queued prompt once',async()=>{
  h=await harness();const dir=h.project('cancel-correction'),sid=await newSession(h,dir),hold=gate();
  const client=stream(h,`directory=${encodeURIComponent(dir)}`);await client.hello;
  h.scripted.setResponses([async()=>{await hold.wait;return fauxAssistantMessage('original');},fauxAssistantMessage('next')]);
  await h.command(promptCommand(h,'base',sid,dir,'start'));await h.waitReceipt('base',['running']);
  const add=(id:string)=>h.request('POST',`/sessions/${sid}/queue`,{id,text:id,model:h.model()});
  try {
    await add('fix');
    const steer=await h.request<{id:string}>('POST',`/sessions/${sid}/queue/fix/steer`,{});
    await h.waitReceipt(steer.body.id,['running']);
    const cancel=await h.request('POST',`/sessions/${sid}/corrections/${steer.body.id}/cancel`,{});
    expect(cancel.status).toBe(200);
    await h.waitReceipt(steer.body.id,['cancelled']);
    expect(h.runtime.ledger.get('base')?.state).toBe('running');
    await add('next');
    expect(h.runtime.queue.state(sid).items.map(i=>i.text)).toEqual(['next']);
    expect(h.runtime.queue.state(sid).corrections).toEqual([]);
  }finally{hold.open();}
  await h.waitReceipt('base',['completed']);await h.waitReceipt('queue-next-1',['completed']);
  await client.waitFor(e=>e.event.type==='session.outcome'&&e.event.properties.commandID==='queue-next-1');
  expect(client.events.filter(e=>e.event.type==='session.outcome').map(e=>e.event.properties.commandID)).toEqual(['base','queue-next-1']);
  expect(h.scripted.calls()).toBe(2);client.close();
});
it("a queued correction is steered into the running turn and marked as steering", async () => {
  h = await harness();
  const dir = h.project("steer");
  const sid = await newSession(h, dir);
  const hold = gate();
  h.scripted.setResponses([async () => { await hold.wait; return fauxAssistantMessage("working"); }, fauxAssistantMessage("corrected")]);
  await h.command(promptCommand(h, "cmd-steer-base", sid, dir, "task"));
  await h.waitReceipt("cmd-steer-base", ["running"]);
  await h.request("POST", `/sessions/${sid}/queue`, { id: "fix", text: "use tabs", model: h.model() });
  const steered = await h.request<{ id: string; kind: string }>("POST", `/sessions/${sid}/queue/fix/steer`, {});
  expect(steered.status).toBe(202);
  expect(steered.body.kind).toBe("steer");
  await h.waitReceipt(steered.body.id, ["running"]);
  const waiting = await h.request<import("../../src/protocol.ts").QueueStateDTO>("GET", `/sessions/${sid}/queue`);
  expect(waiting.body.items).toEqual([]);
  expect(waiting.body.corrections).toEqual([expect.objectContaining({ id: steered.body.id, text: "use tabs", state: "running" })]);
  hold.open();
  await h.waitReceipt("cmd-steer-base", ["completed"]);
  await h.waitReceipt(steered.body.id, ["running", "completed"]);
  const history = await h.request<{ messages: Array<{ info: { role: string }; parts: Array<{ type: string; text?: string; metadata?: Record<string, unknown> }> }> }>("GET", `/sessions/${sid}/messages`);
  const correction = history.body.messages.filter((m) => m.info.role === "user").at(-1)!;
  expect(correction.parts[0].text).toBe("use tabs");
  expect(correction.parts[0].metadata).toEqual({ arvelaSteering: 1 });
  expect((await h.request<{ items: unknown[] }>("GET", `/sessions/${sid}/queue`)).body.items).toHaveLength(0);
  expect((await h.request<import("../../src/protocol.ts").QueueStateDTO>("GET", `/sessions/${sid}/queue`)).body.corrections).toEqual([]);
});

it("a fatal provider error pauses the queue; a recoverable one does not", async () => {
  h = await harness();
  const dir = h.project("errors");
  const sid = await newSession(h, dir);
  h.scripted.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "Model returned malformed tool arguments" }), fauxAssistantMessage("next ok"),
    fauxAssistantMessage("", { stopReason: "error", errorMessage: "Insufficient balance" })]);
  for (const id of ["e1", "e2", "e3", "e4"]) await h.request("POST", `/sessions/${sid}/queue`, { id, text: id, model: h.model() });
  for (let i = 0; i < 300; i++) {
    const state = await h.request<{ armed: boolean; items: unknown[] }>("GET", `/sessions/${sid}/queue`);
    if (!state.body.armed) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  const state = await h.request<{ armed: boolean; pausedReason: string | null; items: Array<{ id: string }> }>("GET", `/sessions/${sid}/queue`);
  expect(state.body.armed).toBe(false);
  expect(state.body.pausedReason).toMatch(/Insufficient balance/);
  expect(state.body.items.map((i) => i.id)).toEqual(["e4"]);
});

it("a held editor blocks only its own position: earlier items run, the tail waits, release continues", async () => {
  h = await harness();
  const dir = h.project("editing-hold");
  const sid = await newSession(h, dir);
  const base = gate(), second = gate();
  h.scripted.setResponses([
    async () => { await base.wait; return fauxAssistantMessage("base done"); },
    fauxAssistantMessage("a done"),
    async () => { await second.wait; return fauxAssistantMessage("b done"); },
  ]);
  await h.command(promptCommand(h, "cmd-hold-base", sid, dir, "base"));
  await h.waitReceipt("cmd-hold-base", ["running"]);
  for (const [id, text] of [["held-a", "a prompt"], ["held-b", "b prompt"], ["held-c", "c prompt"]] as const)
    await h.request("POST", `/sessions/${sid}/queue`, { id, text, model: h.model() });
  const held = await h.request<{ items: Array<{ id: string; held?: boolean }> }>("POST", `/sessions/${sid}/queue/held-b/hold`, {});
  expect(held.body.items).toEqual([
    expect.objectContaining({ id: "held-a" }), expect.objectContaining({ id: "held-b", held: true }), expect.objectContaining({ id: "held-c" }),
  ]);
  base.open();
  await h.waitReceipt("cmd-hold-base", ["completed"]);
  for (let i = 0; i < 200 && !(await userTexts(h, sid)).includes("a prompt"); i++) await new Promise((r) => setTimeout(r, 25));
  expect(await userTexts(h, sid)).toContain("a prompt");
  expect(await userTexts(h, sid)).not.toContain("b prompt");
  const waiting = await h.request<{ items: Array<{ id: string; held?: boolean }> }>("GET", `/sessions/${sid}/queue`);
  expect(waiting.body.items).toEqual([expect.objectContaining({ id: "held-b", held: true }), expect.objectContaining({ id: "held-c" })]);
  await h.request("POST", `/sessions/${sid}/queue/held-b/release`, { drain: true });
  for (let i = 0; i < 200 && !(await userTexts(h, sid)).includes("b prompt"); i++) await new Promise((r) => setTimeout(r, 25));
  expect(await userTexts(h, sid)).toContain("b prompt");
  expect(await userTexts(h, sid)).not.toContain("c prompt");
  second.open();
  for (let i = 0; i < 200 && (await h.request<{ items: unknown[] }>("GET", `/sessions/${sid}/queue`)).body.items.length; i++) await new Promise((r) => setTimeout(r, 25));
});

for (const stop of [true, false]) it(`preserves the right image across ${stop ? 'stop and resume' : 'sibling cancellation'} with identical steering text`, async () => {
  h = await harness();
  const dir = h.project('image-steer'), sid = await newSession(h, dir), hold = gate(), model = h.model('vision');
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
  let seen = 0;
  const inspect = async (context: {messages: unknown[]}) => {
    seen = JSON.stringify(context.messages).split(png).length - 1;
    return fauxAssistantMessage('seen');
  };
  h.scripted.setResponses([async () => { await hold.wait; return fauxAssistantMessage('base'); }, inspect]);
  await h.command(promptCommand(h,'base-image',sid,dir,'start',model));
  await h.waitReceipt('base-image',['running']);
  try {
    for (const id of (stop ? ['keep'] : ['remove','keep'])) {
      await h.request('POST',`/sessions/${sid}/queue`,{id,text:'see',model,parts:id==='keep' ? [{type:'file',mime:'image/png',filename:'pixel.png',url:`data:image/png;base64,${png}`}] : []});
      const steer=await h.request<{id:string}>('POST',`/sessions/${sid}/queue/${id}/steer`,{});
      await h.waitReceipt(steer.body.id,['running']);
      if (id==='remove') expect(steer.body.id).toBe('queue-remove-1');
    }
    if (stop) {
      const stopping=h.request('POST',`/sessions/${sid}/stop`,{});
      await h.waitReceipt('queue-keep-1',['cancelled']);hold.open();await stopping;
      const state=h.runtime.queue.state(sid);
      expect(state.armed).toBe(false);
      expect(state.items).toMatchObject([{text:'see',attachments:[{name:'pixel.png',mime:'image/png'}]}]);
      h.scripted.setResponses([inspect]);
      await h.request('POST',`/sessions/${sid}/queue/resume`,{});
      await h.waitReceipt(`queue-${state.items[0].id}-1`,['completed']);
    } else {
      expect((await h.request('POST',`/sessions/${sid}/corrections/queue-remove-1/cancel`,{})).status).toBe(200);
      hold.open();await h.waitReceipt('base-image',['completed']);
    }
    expect(seen).toBe(1);
  } finally { hold.open(); }
});

it("queued items and their prepared attachments survive a runtime restart", async () => {
  const data = (await import("../helpers.ts")).tempDir("queue-restart");
  const scripted = await scriptedRuntime(path.join(data, "scripted-agent"));
  h = await harness({ data, scripted });
  const dir = h.project("restart");
  const sid = await newSession(h, dir);
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
  await h.request("POST", `/sessions/${sid}/queue/pause`, {});
  await h.request("POST", `/sessions/${sid}/queue`, { id: "persisted", text: "see image", model: h.model("vision"),
    parts: [{ type: "file", mime: "image/png", filename: "pixel.png", url: `data:image/png;base64,${png}` }] });
  await h.request("POST", `/sessions/${sid}/queue/pause`, {});
  await h.stop();
  h = await harness({ data, scripted });
  const state = await h.request<{ items: Array<{ id: string; attachments?: Array<{ name: string; mime: string }> }> }>("GET", `/sessions/${sid}/queue`);
  expect(state.body.items).toEqual([expect.objectContaining({ id: "persisted", attachments: [expect.objectContaining({ name: "pixel.png", mime: "image/png" })] })]);
  let sawImage = false;
  h.scripted.setResponses([async (context) => {
    sawImage = JSON.stringify(context.messages).includes(png);
    return fauxAssistantMessage("seen");
  }]);
  await h.request("POST", `/sessions/${sid}/queue/resume`, {});
  for (let i = 0; i < 200 && (await h.request<{ items: unknown[] }>("GET", `/sessions/${sid}/queue`)).body.items.length; i++) await new Promise((r) => setTimeout(r, 25));
  expect(sawImage).toBe(true);
});
