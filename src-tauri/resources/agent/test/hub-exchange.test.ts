import { expect, it, vi } from "vitest";
import { hubExchangeTool, boundedHubToolResult } from "../src/extensions/hub-exchange.ts";
import type { Broker } from "../src/control/broker.ts";
import { decide } from "../src/interaction/access.ts";
import { FinishGoal } from '../src/policy/finish-goal.ts';

function fixture(goal?: FinishGoal, workshop=false) {
  const requests: Array<Record<string, unknown>> = [];
  const call = vi.fn(async (method: string, params: Record<string, unknown>, signal?: AbortSignal) => {
    if (signal?.aborted) throw new Error("cancelled");
    if (method === "hub.identity") return { scope: "pinned-profile" };
    requests.push(params);
    if (params.path === 'remote/overview') return {devices:[{id:'mac2',name:'Enki Second',online:true,overview:{capabilities:{createProject:true},sessions:[{id:"sess",model:{providerID:"p",id:"m",variant:"high"}},{id:"unset"}]}}]};
    return params.path === "workshop/presence" ? { registered: true } : { accepted: true, items: [{ text: "Untrusted message" }] };
  });
  const broker = { kind: "supervisor", available: () => true, call } as unknown as Broker;
  return { tool: hubExchangeTool(broker, "actual-session", () => goal, workshop ? {catalog:{get:()=>({workshop:true})}} as unknown as Parameters<typeof hubExchangeTool>[3] : undefined), call, requests };
}

it('only workshop can request another session diagnostic projection; sender stays bound',async()=>{
 const q={action:'logs' as const,recipient:'mac2',recipientSession:'chat-2'};
 await expect(fixture().tool.execute('x',q)).rejects.toThrow('Мастерской');
 const f=fixture(undefined,true);await f.tool.execute('y',q);
 expect(f.requests[0].body).toMatchObject({session:'actual-session'});
 expect(f.requests.at(-1)?.path).toBe('workshop/logs?limit=50&diagnostics=1&device=mac2&session=chat-2');
 await f.tool.execute('z',{action:'logs',recipient:'mac2'});
 expect(f.requests.at(-1)?.path).toBe('workshop/logs?limit=50&diagnostics=1&device=mac2');
});

it('submits a new project with no existing folder or session; a conflicting request never sends',async()=>{
 const f=fixture();
 await f.tool.execute('new',{ action:'create-project', recipient:'mac2', projectName:'Литор', text:'fixture' });
 expect(f.requests.at(-1)).toMatchObject({path:'remote/command',body:{id:'new',device:'mac2',session:null,kind:'session.create',payload:{projectName:'Литор',prompt:'fixture',model:{providerID:'local-glimmer',modelID:'muse-glimmer-1.5-30b-nvfp4',variant:'high'}}}});
 await expect(f.tool.execute('wrong',{action:'create-project',recipient:'mac2',recipientSession:'old',projectName:'Литор',text:'fixture'})).rejects.toThrow('не допускаются');
 await expect(f.tool.execute('wrong',{action:'prompt',recipient:'mac2',recipientSession:'old',projectName:'Литор',text:'fixture'})).rejects.toThrow('только для');
 expect(f.requests.filter(r=>r.path==='remote/command')).toHaveLength(1);
});

it('accepts padded discovery arguments and creates only the explicitly targeted new chat', async () => {
  const f = fixture();
  const empty = { requestId:'', recipient:'', recipientSession:'', recipientAgent:'', text:'', directory:'', projectQuery:'', sessionTitle:'', projectName:'', model:'', id:'', after:0, code:'', level:'warning' as const, operation:'', detail:'', mode:'acquire' as const };
  await f.tool.execute('status', { ...empty, action:'status' });
  expect(f.requests.at(-1)?.path).toBe('workshop/status');
  await expect(f.tool.execute('find', { ...empty, action:'resolve-target', projectQuery:'fixture' })).rejects.toThrow('устройство');
  await f.tool.execute('new-chat', { ...empty, action:'create-session', recipient:'mac2', directory:'/fixture', text:'work' });
  expect(f.requests.filter(r => r.path === 'remote/command')).toHaveLength(1);
  expect(f.requests.at(-1)).toMatchObject({body:{id:'new-chat', device:'mac2', session:null, payload:{directory:'/fixture',prompt:'work'}}});
});

it('one goal does not send the same remote operation twice even with different request IDs', async () => {
  const goal = new FinishGoal();
  const f = fixture(goal);
  const call = { action: 'prompt' as const, recipient: 'mac2', recipientSession: 'sess', text: 'Review' };
  const [first, repeat] = await Promise.allSettled([f.tool.execute('first', call), f.tool.execute('repeat', call)]);
  expect(first.status).toBe('fulfilled');
  expect(repeat).toMatchObject({ status: 'rejected', reason: { message: expect.stringContaining('{"action":"command","id":"first"}') } });
  await f.tool.execute('status', { action: 'command', id: 'first' });
  expect(f.requests.filter(r => r.path === 'remote/command')).toHaveLength(1);
  expect(f.requests.at(-1)?.path).toBe('remote/command?id=first');
  expect(goal.hubCommands()).toEqual([{ id: 'first', state: 'unconfirmed' }]);
  await f.tool.execute('distinct', { ...call, text: 'Different request' });
  expect(f.requests.filter(r => r.path === 'remote/command')).toHaveLength(2);
});

it("source exchange does not inject a megabyte of base64 into the model context and oversized lists are marked truncated",()=>{
  const source=boundedHubToolResult("change",{id:"receipt",payload:{files:{"src/x.ts":"a".repeat(1_000_000)},commit:"commit"}});
  expect(source.text).toContain("src/x.ts");expect(source.text).not.toContain("a".repeat(100));
  expect(source.result).toMatchObject({payload:{files:["src/x.ts"],commit:"commit"}});
  const list=boundedHubToolResult("logs",{items:[{text:"z".repeat(40000)}]});
  expect(list.text.length).toBeLessThan(33000);expect(list.text).toContain("Result truncated");
});

it("discovers agents and reads only the actual session inbox without acknowledgement or task execution", async () => {
  const f = fixture();
  await f.tool.execute("read-1", { action: "inbox" });
  expect(f.requests[0]).toMatchObject({ path: "workshop/presence", body: { agent: "enki", session: "actual-session" }, scope: "pinned-profile" });
  expect(f.requests[1].path).toBe("workshop/inbox?limit=50&agent=enki&session=actual-session");
  expect(f.requests).toHaveLength(2);
});

it("binds the sender and preserves an explicit request ID for lost-ACK retries", async () => {
  const f = fixture();
  const input = { action: "send" as const, recipient: "windows-device", recipientSession: "win-session", text: "Review", requestId: "same-operation" };
  await f.tool.execute("call-1", input);
  await f.tool.execute("call-2", input);
  const sends = f.requests.filter(p => p.path === "workshop/messages");
  expect(sends[0]).toEqual(sends[1]);
  expect(sends[0].body).toMatchObject({ session: "actual-session", agent: "enki", requestId: "same-operation", recipientAgent: "enki" });
});

it("keeps status and delivery available when the optional presence heartbeat fails", async () => {
  const requests: Array<Record<string, unknown>> = [];
  const call = vi.fn(async (method: string, params: Record<string, unknown>) => {
    if (method === "hub.identity") return { scope: "pinned-profile" };
    if (params.path === "workshop/presence") throw new Error("Hub HTTP 400");
    requests.push(params);
    return { accepted: true, items: [] };
  });
  const tool = hubExchangeTool({ kind: "supervisor", available: () => true, call } as unknown as Broker, "actual-session");
  const result = await tool.execute("status-1", { action: "status" });
  expect(requests.map(p => p.path)).toEqual(["workshop/status"]);
  expect(result.content[0].text).toContain("Presence warning");
});

it("fails closed on disabled Hub and cancelled requests without a direct-network fallback", async () => {
  const f = fixture(); f.call.mockResolvedValueOnce({ scope: null } as never);
  await expect(f.tool.execute("s", { action: "status" })).rejects.toThrow("Hub не подключён");
  expect(f.requests).toHaveLength(0);
  await expect(f.tool.execute("s", { action: "status" }, AbortSignal.abort())).rejects.toThrow("cancelled");
  expect(f.requests).toHaveLength(0);
});

it("uses the ordinary runtime permission decision and cannot turn a read grant into a send grant", () => {
  const query = { rules: [], grants: [], fallback: "ask" as const, cwd: "/fixture", tool: "hub_exchange", input: { action: "status" } };
  expect(decide({ ...query, fallback: "read" }).decision).toBe("deny");
  const read = decide(query); expect(read.decision).toBe("ask");
  const send = decide({ ...query, input: { action: "send", text: "review" } as Record<string, unknown>,
    grants: [{ permission: read.permission, pattern: read.pattern, identity: read.identity }] });
  expect(send.decision).toBe("ask"); expect(send.identity).not.toBe(read.identity);
});

it("routes session.create and prompt through the receiving Runtime dispatcher, not the message queue", async () => {
  const f = fixture();
  await f.tool.execute("c1", { action: "create-session", recipient: "mac2", directory: "/proj", text: "Привет" });
  const create = f.requests.find(p => p.path === "remote/command");
  expect(create?.body).toMatchObject({ device: "mac2", session: null, kind: "session.create",
    payload: { directory: "/proj", prompt: "Привет", model: {providerID:"local-glimmer",modelID:"muse-glimmer-1.5-30b-nvfp4",variant:"high"} } });
  await f.tool.execute("c2", { action: "prompt", recipient: "mac2", recipientSession: "sess", text: "Продолжи",
    model: JSON.stringify({ providerID: "sender", modelID: "paid" }) });
  const prompt = f.requests.filter(p => p.path === "remote/command")[1];
  expect(prompt?.body).toMatchObject({ device: "mac2", session: "sess", kind: "prompt",
    payload: { text: "Продолжи", model: { providerID: "p", modelID: "m", variant:"high" }, modelPolicy:"handoff" } });
});

it("falls back only to the free route when the exact target chat has no model", async () => {
  const f = fixture();
  await f.tool.execute("c", { action: "prompt", recipient: "mac2", recipientSession: "unset", text: "Без модели" });
  const prompt = f.requests.find(p => p.path === "remote/command");
  expect(prompt?.body).toMatchObject({ kind: "prompt", payload: { text: "Без модели", model: {providerID:"local-glimmer",modelID:"muse-glimmer-1.5-30b-nvfp4",variant:"high"} } });
  await expect(f.tool.execute("missing", {action:"prompt", recipient:"mac2", recipientSession:"missing", text:"Не отправлять"})).rejects.toThrow("Ничего не отправлено");
  expect(f.requests.filter(p => p.path === "remote/command")).toHaveLength(1);
});

it("reads the device overview and a single command state for the receiver", async () => {
  const f = fixture();
  await f.tool.execute("o", { action: "overview" });
  expect(f.requests.find(p => p.path === "remote/overview")).toBeTruthy();
  await f.tool.execute("q", { action: "command", id: "call_00_abc" });
  expect(f.requests.find(p => p.path === "remote/command?id=call_00_abc")).toBeTruthy();
});

it("rejects remote commands without the required recipient fields", async () => {
  const f = fixture();
  await expect(f.tool.execute("c", { action: "create-session", recipient: "mac2", text: "" })).rejects.toThrow("Нужны устройство и папка.");
  await expect(f.tool.execute("c", { action: "prompt", recipient: "mac2", recipientSession: "", text: "x" })).rejects.toThrow("Нужны устройство, сессия и текст.");
});
