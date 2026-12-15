import { afterEach, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { decide, evaluate, outsideDirectory } from "../src/interaction/access.ts";
import { exactIdentity, permissionPreview, storedGrant } from "../src/interaction/grants.ts";
import { prepareToolPaths, normalizeToolPath } from "../src/interaction/access-paths.ts";
import { InteractionBroker } from "../src/interaction/broker.ts";
import { Database } from "../src/store/db.ts";
import { EventJournal } from "../src/store/events.ts";
import { SessionCatalog } from "../src/sessions/catalog.ts";

const fixtures: Array<() => void> = [];
it('answering in the last instant holds only this question until reply or Stop', async () => {
  const f = fixture(); vi.useFakeTimers();
  const ask = {sessionID:'s', directory:f.project, questions:[{question:'Когда?'}]};
  const a = f.broker.askQuestion(ask), b = f.broker.askQuestion(ask);
  const abort = new AbortController(), c = f.broker.askQuestion({...ask, signal:abort.signal});
  const [first, other, stopped] = f.broker.pendingQuestions();
  vi.advanceTimersByTime(49);
  expect(f.broker.holdQuestion(other.id,'s',f.external)).toBe(false);
  expect(f.broker.holdQuestion(other.id,'wrong',f.project)).toBe(false);
  for (const id of [first.id, first.id, stopped.id]) expect(f.broker.holdQuestion(id,'s',f.project)).toBe(true);
  vi.advanceTimersByTime(3_600_000);
  expect(await b).toEqual({rejected:true});
  expect(f.broker.pendingQuestions()).toEqual([first,stopped]);
  abort.abort(); expect(await c).toEqual({rejected:true});
  expect(f.broker.replyQuestion(first.id,[['Сейчас']])).toBe(true);
  expect(await a).toMatchObject({answers:[['Сейчас']]});
  expect(f.broker.holdQuestion(first.id,'s',f.project)).toBe(false);
});

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); for (const close of fixtures.splice(0)) close(); });
function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "enki-permission-fixture-")));
  const project = path.join(root, "project"), external = path.join(root, "external");
  fs.mkdirSync(project); fs.mkdirSync(external);
  const db = new Database(path.join(root, "metadata.sqlite")), events = new EventJournal(db);
  const broker = new InteractionBroker(db, events, 50);
  fixtures.push(() => { try { broker.cancelAll(); } catch { /* RED baseline cleanup. */ } db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, project, external, db, events, broker };
}
const denyExternal = [{ permission: "external_directory", pattern: "*", action: "deny" as const }];

it("only an absent stored policy inherits the runtime mode", () => {
  const f = fixture(), catalog = new SessionCatalog(f.db, f.events);
  catalog.insert({ id: "fixture-session", directory: f.project, title: "Policy", created: 1, updated: 1,
    permission: null, archived: null, parentId: null, sessionFile: null, origin: { kind: "pi" }, workshop: false, model: null });
  expect(catalog.get("fixture-session")?.permission).toBeNull();
  expect(catalog.toolRules("missing", f.project)).toEqual([{ permission: "*", pattern: "*", action: "deny" }]);
  for (const stored of ["{", '{"action":"allow"}']) {
    f.db.run("UPDATE sessions SET permission=? WHERE id=?", stored, "fixture-session");
    expect(catalog.get("fixture-session")?.permission).toEqual([{ permission: "*", pattern: "*", action: "deny" }]);
    catalog.update("fixture-session", { title: "Renamed" });
    expect(f.db.get("SELECT permission FROM sessions WHERE id=?", "fixture-session")?.permission).toBe(stored);
  }
});

it("records the permission decision without persisting live tool arguments", async () => {
  const f = fixture(), argument = "fixture confidential command argument";
  const pending = f.broker.askPermission({ sessionID: "fixture-session", directory: f.project, permission: "edit",
    pattern: argument, tool: "write", callID: "c", title: "Write", summary: argument });
  const req = f.broker.pendingPermissions()[0];
  expect(req.patterns).toEqual([argument]);
  expect(f.broker.replyPermission(req.id, "reject")).toBe(true);
  await expect(pending).resolves.toBe("reject");
  const rows = f.db.all("SELECT payload,time FROM events ORDER BY seq");
  expect(JSON.stringify(rows)).not.toContain(argument);
  expect(rows.map(row => JSON.parse(String(row.payload)))).toEqual([
    expect.objectContaining({ type: "permission.requested", properties: expect.objectContaining({ requestID: req.id }) }),
    expect.objectContaining({ type: "permission.replied", properties: expect.objectContaining({ requestID: req.id, reply: "reject", by: "user" }) }),
  ]);
});

it("revokes remembered grants for just the requested session and records the decision", async () => {
  const f = fixture(), row = storedGrant({ permission: "edit", identity: exactIdentity("edit", "fixture") });
  for (const id of ["fixture-session", "another-session"]) f.db.run(
    "INSERT INTO permission_grants(session_id,permission,pattern,created) VALUES(?,?,?,?)", id, row.permission, row.pattern, 1);
  expect(f.broker.revokeGrants("fixture-session", f.project)).toBe(1);
  expect(f.broker.grants("fixture-session")).toEqual([]);
  expect(f.broker.grants("another-session")).toHaveLength(1);
  expect(f.db.all("SELECT payload FROM events WHERE type='permission.grants_revoked'")).toHaveLength(1);
});

it("treats Windows separators as literals and uses the last matching rule", () => {
  const rules = [
    { permission: "edit", pattern: "C:\\work\\*.txt", action: "allow" as const },
    { permission: "edit", pattern: "C:\\work\\account?.txt", action: "deny" as const },
  ];
  expect(evaluate(rules, "edit", "C:\\work\\note.txt")).toBe("allow");
  expect(evaluate(rules, "edit", "C:\\work\\account1.txt")).toBe("deny");
  expect(evaluate(rules, "edit", "C:\\elsewhere\\note.txt")).toBeNull();
});

it("keeps the recap of completed work in the question event sent to the client", async () => {
  const f = fixture();
  const pending = f.broker.askQuestion({ sessionID: "s", directory: f.project, questions: [{ question: "Что дальше?", context: "Логи собраны, причина найдена; нужен выбор каталога." }] });
  const rows = f.db.all("SELECT payload FROM events WHERE type='question.asked'");
  expect(rows.length).toBe(1);
  const event = JSON.parse((rows[0] as { payload: string }).payload);
  expect(event.properties.questions[0].context).toBe("Логи собраны, причина найдена; нужен выбор каталога.");
  expect(f.broker.replyQuestion(event.properties.id, [["Да"]])).toBe(true);
  await expect(pending).resolves.toMatchObject({ answers: [["Да"]] });
});
it("default-read denies an external write before any approval can be requested", () => {
  const f = fixture();
  expect(decide({ rules: [], grants: [], fallback: "read", cwd: f.project, tool: "write", input: { path: path.join(f.external, "new.txt"), content: "NO" } }).decision).toBe("deny");
});
it("custom edit deny dominates external ask", () => {
  const f = fixture();
  const rules = [{ permission: "external_directory", pattern: "*", action: "ask" as const }, { permission: "edit", pattern: "*", action: "deny" as const }];
  expect(decide({ rules, grants: [], fallback: "ask", cwd: f.project, tool: "edit", input: { path: path.join(f.external, "new.txt") } }).decision).toBe("deny");
});
it("literal question mark remembered grant cannot authorize a different filename", async () => {
  const f = fixture(), input = { path: path.join(f.project, "report?.txt") };
  const first = decide({ rules: [{ permission: "read", pattern: "*", action: "ask" }], grants: [], fallback: "ask", cwd: f.project, tool: "read", input });
  const pending = f.broker.askPermission({ sessionID: "fixture-session", directory: f.project, tool: "read", callID: "call1", title: "Read", summary: "Read exact target", permission: first.permission, pattern: first.pattern,
    ...("identity" in first ? { identity: String(first.identity) } : {}) });
  f.broker.replyPermission(f.broker.pendingPermissions()[0].id, "always"); await pending;
  const second = decide({ rules: [{ permission: "read", pattern: "*", action: "ask" }], grants: f.broker.grants("fixture-session"), fallback: "ask", cwd: f.project, tool: "read", input: { path: path.join(f.project, "report1.txt") } });
  expect(second.decision).toBe("ask");
});
it("distinct long commands retain distinct permission identity", () => {
  const f = fixture(), prefix = "x".repeat(2100);
  const a = decide({ rules: [], grants: [], fallback: "ask", cwd: f.project, tool: "bash", input: { command: prefix + " FIRST" } });
  const b = decide({ rules: [], grants: [], fallback: "ask", cwd: f.project, tool: "bash", input: { command: prefix + " SECOND" } });
  expect(a.pattern).not.toBe(b.pattern);
});
it("tilde, file URL and symlink targets obey external-directory deny", () => {
  const f = fixture();
  vi.spyOn(os, "homedir").mockReturnValue(f.root);
  fs.writeFileSync(path.join(f.external, "target.txt"), "fixture only");
  fs.symlinkSync(f.external, path.join(f.project, "link"));
  for (const target of ["~/fixture-unread-secret.txt", new URL(`file://${f.external}/target.txt`).href, "link/target.txt", "link/new/child.txt"]) {
    const verdict = decide({ rules: denyExternal, grants: [], fallback: "ask", cwd: f.project, tool: "read", input: { path: target } });
    expect(verdict.decision, target).toBe("deny");
  }
  expect(outsideDirectory(f.project, { path: "..valid-local-name" })).toBeNull();
});
it("reply event storage failure settles the waiting tool and clears its timer", async () => {
  const f = fixture(), pending = f.broker.askPermission({ sessionID: "fixture-session", directory: f.project, permission: "edit", pattern: "file.txt", tool: "write", callID: "call", title: "Write", summary: "fixture" });
  const observed = pending.then(value => value, () => "storage-failed");
  const id = f.broker.pendingPermissions()[0].id;
  vi.spyOn(f.events, "append").mockImplementation(() => { throw new Error("synthetic durable write failure"); });
  try { f.broker.replyPermission(id, "once"); } catch { /* HTTP may report a truthful storage error. */ }
  const outcome = await Promise.race([observed, new Promise(resolve => setTimeout(() => resolve("HUNG"), 100))]);
  expect(outcome).toBe("storage-failed"); expect(f.broker.pendingPermissions()).toEqual([]);
});
it("asked-event storage failure cannot leave orphan pending requests", async () => {
  const f = fixture();
  vi.spyOn(f.events, "append").mockImplementation(() => { throw new Error("synthetic durable write failure"); });
  await expect(f.broker.askDialog("fixture-session", f.project, { method: "confirm", title: "Confirm", message: "fixture" })).rejects.toThrow();
  expect(f.broker.pendingDialogs()).toEqual([]);
});

function ask(f: ReturnType<typeof fixture>, signal?: AbortSignal) {
  return f.broker.askPermission({ sessionID: "fixture-session", directory: f.project, permission: "edit", pattern: "file.txt", identity: exactIdentity("edit", "fixture"), tool: "write", callID: "call", title: "Write", summary: "fixture", signal });
}
it("always grant and reply event roll back atomically on storage failure, preserving the cause", async () => {
  const f = fixture(), pending = ask(f), result = pending.catch(error => error);
  const id = f.broker.pendingPermissions()[0].id, failure = new Error("synthetic sqlite failure");
  vi.spyOn(f.events, "append").mockImplementation(() => { throw failure; });
  expect(() => f.broker.replyPermission(id, "always")).toThrow("Не удалось сохранить ответ");
  expect((await result).cause).toBe(failure);
  expect(f.broker.grants("fixture-session")).toEqual([]);
  expect(f.db.all("SELECT * FROM permission_grants")).toEqual([]);
  expect(f.db.all("SELECT * FROM events WHERE type='permission.replied'")).toEqual([]);
  expect(f.broker.replyPermission(id, "once")).toBe(false);
});
it("rollback of an enclosing request transaction clears pending and rejects instead of hanging", async () => {
  const f = fixture();
  let result: Promise<unknown> | undefined;
  expect(() => f.db.transaction(() => { result = ask(f).catch(error => error); throw new Error("outer rollback"); })).toThrow("outer rollback");
  expect(await result).toMatchObject({ name: "InteractionStorageError" });
  expect(f.broker.pendingPermissions()).toEqual([]);
  expect(f.db.all("SELECT * FROM events WHERE type='permission.asked'")).toEqual([]);
});
it("rollback of an enclosing reply transaction cannot approve, leave a grant or hang a tool", async () => {
  const f = fixture(), pending = ask(f), result = pending.catch(error => error);
  const id = f.broker.pendingPermissions()[0].id;
  expect(() => f.db.transaction(() => { expect(f.broker.replyPermission(id, "always")).toBe(true); throw new Error("outer rollback"); })).toThrow("outer rollback");
  expect(await result).toMatchObject({ name: "InteractionStorageError" });
  expect(f.broker.hasPending("fixture-session")).toBe(false);
  expect(f.db.all("SELECT * FROM permission_grants")).toEqual([]);
  expect(f.db.all("SELECT * FROM events WHERE type='permission.replied'")).toEqual([]);
});
it.each(["deadline", "abort", "stop"] as const)("%s write failure rejects safely, clears timers and listeners", async method => {
  vi.useFakeTimers();
  const f = fixture(), controller = new AbortController();
  const remove = vi.spyOn(controller.signal, "removeEventListener");
  const result = ask(f, controller.signal).catch(error => error), failure = new Error("synthetic reply failure");
  vi.spyOn(f.events, "append").mockImplementation(() => { throw failure; });
  if (method === "deadline") await vi.advanceTimersByTimeAsync(51);
  else if (method === "abort") controller.abort();
  else f.broker.cancelSession("fixture-session");
  expect(await result).toMatchObject({ name: "InteractionStorageError", cause: failure });
  expect(f.broker.pendingPermissions()).toEqual([]); expect(vi.getTimerCount()).toBe(0);
  expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
  await vi.advanceTimersByTimeAsync(1000);
});
it("a post-commit observer failure cannot revoke a durable approval", async () => {
  const f = fixture(), pending = ask(f), append = f.events.append.bind(f.events);
  vi.spyOn(f.events, "append").mockImplementation((...args) => { const value = append(...args); f.db.afterCommit(() => { throw new Error("synthetic observer failure"); }); return value; });
  expect(f.broker.replyPermission(f.broker.pendingPermissions()[0].id, "always")).toBe(true);
  expect(await pending).toBe("always"); expect(f.broker.grants("fixture-session")).toHaveLength(1);
  expect(f.db.all("SELECT * FROM events WHERE type='permission.replied'")).toHaveLength(1);
});
it("once never creates persistent authority; legacy untyped rows cannot authorize arbitrary future tools", async () => {
  const f = fixture(), pending = ask(f);
  f.broker.replyPermission(f.broker.pendingPermissions()[0].id, "once"); expect(await pending).toBe("once");
  expect(f.db.all("SELECT * FROM permission_grants")).toEqual([]);
  f.db.run("INSERT INTO permission_grants VALUES(?,?,?,?)", "fixture-session", "bash", "*", Date.now());
  expect(f.broker.grants("fixture-session")).toEqual([]);
  expect(decide({ rules: [], grants: f.broker.grants("fixture-session"), fallback: "ask", cwd: f.project, tool: "bash", input: { command: "echo test" } }).decision).toBe("ask");
});
it("remembered MCP permission binds all arguments, is scoped to the session, and cannot override a later deny", async () => {
  const f = fixture(), input = { path: "report.txt", operation: "read" };
  const first = decide({ rules: [], grants: [], fallback: "ask", cwd: f.project, tool: "plugin_data", input });
  const pending = f.broker.askPermission({ sessionID: "fixture-session", directory: f.project, tool: "plugin_data", callID: "call", title: "Plugin", summary: "fixture", permission: first.permission, pattern: first.pattern, identity: first.identity });
  f.broker.replyPermission(f.broker.pendingPermissions()[0].id, "always"); await pending;
  const query = { rules: [], grants: f.broker.grants("fixture-session"), fallback: "ask" as const, cwd: f.project, tool: "plugin_data", input };
  expect(decide(query).decision).toBe("allow");
  expect(decide({ ...query, input: { ...input, operation: "delete" } }).decision).toBe("ask");
  expect(decide({ ...query, grants: f.broker.grants("other-session") }).decision).toBe("ask");
  expect(decide({ ...query, rules: [{ permission: "plugin_data", pattern: "*", action: "deny" }] }).decision).toBe("deny");
});
it("authored relative path rules keep last-match and glob meaning after canonicalization", () => {
  const f = fixture(), input = { path: "source/example.ts" };
  prepareToolPaths("write", input, f.project);
  const query = { rules: [{ permission: "edit", pattern: "*", action: "deny" as const }, { permission: "edit", pattern: "source/*.ts", action: "allow" as const }], grants: [], fallback: "ask" as const, cwd: f.project, tool: "write", input };
  expect(decide(query).decision).toBe("allow");
  expect(decide({ ...query, rules: [...query.rules, { permission: "edit", pattern: "source/example.ts", action: "deny" }] }).decision).toBe("deny");
});
it("approved symlink aliases cannot redirect an SDK target while the user answers", () => {
  const f = fixture(), original = path.join(f.project, "original");
  fs.mkdirSync(original); fs.symlinkSync(original, path.join(f.project, "link"));
  const input = { path: "link/new.txt", content: "test" };
  prepareToolPaths("write", input, f.project);
  fs.unlinkSync(path.join(f.project, "link")); fs.symlinkSync(f.external, path.join(f.project, "link"));
  prepareToolPaths("write", input, f.project);
  expect(input.path).toBe(path.join(original, "new.txt"));
});
it("normalization matches SDK Windows drive and user-space conventions without rewriting unknown plugin arguments", () => {
  const options = { platform: "win32" as const, home: "C:\\Users\\fixture" };
  expect(normalizeToolPath("/c/example/file.txt", options)).toBe("C:\\example\\file.txt");
  const f = fixture(), input = { path: "~/opaque-plugin-value" };
  prepareToolPaths("custom_extension", input, f.project); expect(input.path).toBe("~/opaque-plugin-value");
});
it("permission preview removes encoded credential query and userinfo while identity stays distinct", () => {
  const a = "curl 'https://firstsecret:secondsecret@example.invalid/api?api%5Fkey=thirdsecret&token=fourthsecret' Bearer fifthsecret";
  const preview = permissionPreview(a);
  for (const secret of ["firstsecret", "secondsecret", "thirdsecret", "fourthsecret", "fifthsecret"]) expect(preview).not.toContain(secret);
  expect(exactIdentity("fetch", a)).not.toBe(exactIdentity("fetch", a.replace("thirdsecret", "different")));
  const malformed = permissionPreview("https://usersecret:passsecret@[invalid/?api%5fkey=querysecret");
  for (const secret of ["usersecret", "passsecret", "querysecret"]) expect(malformed).not.toContain(secret);
});
it("normal extension confirms remain interactive even when tool access is full", async () => {
  const f = fixture(), pending = f.broker.askDialog("fixture-session", f.project, { method: "confirm", title: "Plugin confirm", message: "Proceed?" });
  expect(f.broker.pendingDialogs()).toHaveLength(1);
  f.broker.replyDialog(f.broker.pendingDialogs()[0].id, { confirmed: false });
  expect(await pending).toEqual({ confirmed: false });
});

it("canonical target preparation preserves Unicode spaces inherited from the SDK working directory", () => {
  const f = fixture(), cwd = path.join(f.root, "non\u00a0breaking"); fs.mkdirSync(cwd);
  const input = { path: "new.txt", content: "test" }; prepareToolPaths("write", input, cwd);
  expect(input.path).toBe("new.txt");
  const verdict = decide({ rules: [], grants: [], fallback: "ask", cwd, tool: "write", input });
  expect(verdict.permission).toBe("edit"); expect(verdict.pattern).toBe(path.join(cwd, "new.txt"));
});


it("an explicit Bash always grant covers new commands only in that chat, respecting deny and read-only", async () => {
  const f=fixture();
  const q={rules:[],grants:[],fallback:"ask" as const,cwd:f.project,tool:"bash",input:{command:"echo first",timeout:10}};
  const verdict=decide(q);
  const pending=f.broker.askPermission({sessionID:"fixture-session",directory:f.project,permission:verdict.permission,pattern:verdict.pattern,identity:verdict.identity,tool:"bash",callID:"bash-first",title:"Bash",summary:"echo first"});
  f.broker.replyPermission(f.broker.pendingPermissions()[0].id,"always");await pending;
  const grants=f.broker.grants("fixture-session"),next={...q,grants,input:{command:"echo second",timeout:20}};
  expect(decide(next).decision).toBe("allow");
  expect(decide({...next,grants:f.broker.grants("other-session")}).decision).toBe("ask");
  expect(decide({...next,tool:"plugin_mutate"}).decision).toBe("ask");
  expect(decide({...next,tool:"write",input:{path:"file.txt"}}).decision).toBe("ask");
  expect(decide({...next,fallback:"read"}).decision).toBe("deny");
  expect(decide({...next,rules:[{permission:"bash",pattern:"*",action:"deny"}]}).decision).toBe("deny");
});

it("Bash always settles another already waiting Bash call after its grant commits", async () => {
  const f=fixture();
  const query=(command:string)=>decide({rules:[],grants:f.broker.grants("fixture-session"),fallback:"ask",cwd:f.project,tool:"bash",input:{command}});
  const ask=(command:string)=>{const v=query(command);return f.broker.askPermission({sessionID:"fixture-session",directory:f.project,permission:v.permission,pattern:v.pattern,identity:v.identity,tool:"bash",callID:command,title:"Bash",summary:command,reevaluate:()=>query(command).decision});};
  const first=ask("echo first"),second=ask("echo second");
  const ids=f.broker.pendingPermissions().map(p=>p.id);
  f.broker.replyPermission(ids[0],"always");
  expect(await first).toBe("always");
  expect(f.broker.pendingPermissions()).toEqual([]);
  expect(await second).toBe("once");
});


it("new Bash scope survives a fresh database reader without widening old exact approvals", async () => {
  const f=fixture(),q={rules:[],grants:[],fallback:"ask" as const,cwd:f.project,tool:"bash",input:{command:"echo first"}};
  const initial=decide(q),old=storedGrant({permission:"bash",identity:initial.identity});
  f.db.run("INSERT INTO permission_grants VALUES(?,?,?,?)","old-chat",old.permission,old.pattern,Date.now());
  expect(decide({...q,grants:f.broker.grants("old-chat")}).decision).toBe("allow");
  expect(decide({...q,grants:f.broker.grants("old-chat"),input:{command:"echo changed"}}).decision).toBe("ask");
  const pending=f.broker.askPermission({sessionID:"new-chat",directory:f.project,permission:"bash",pattern:initial.pattern,identity:initial.identity,tool:"bash",callID:"remember-bash",title:"Bash",summary:"fixture"});
  f.broker.replyPermission(f.broker.pendingPermissions()[0].id,"always");await pending;
  const reader=new Database(path.join(f.root,"metadata.sqlite"));
  try {const broker=new InteractionBroker(reader,new EventJournal(reader));expect(decide({...q,grants:broker.grants("new-chat"),input:{command:"echo changed"}}).decision).toBe("allow");}
  finally {reader.close();}
});
