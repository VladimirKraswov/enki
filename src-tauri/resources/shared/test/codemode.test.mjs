import { test } from "node:test";
import assert from "node:assert/strict";
import { execute, makeImageApi, CODE_MAX_BYTES, RESULT_MAX_BYTES } from "../codemode-core.mjs";
import { stdioEnvironment } from "../registry.mjs";

const CTX = { engine: "pi", sessionID: "s-test" };

function fakeRun() {
  const calls = [];
  const run = async (name, args) => {
    calls.push({ name, args });
    if (name === "generate_image") return { id: "job-1", state: "queued" };
    if (name === "image_status") return args.job_id ? { id: "job-1", state: "completed" } : { status: "ready" };
    if (name === "get_images") return { status: "completed", images: [{ name: "image-01.png", url: "file:///tmp/.enki/generated-images/job-1/image-01.png", width: 1024, height: 1024 }] };
    if (name === "image_inputs") return { inputs: [], can_review: true };
    if (name === "cancel_image") return { state: "cancelled" };
    if (name === "edit_image") return { id: "job-2", state: "queued" };
    throw new Error("unexpected " + name);
  };
  return { run, calls };
}

test('draw hands pixels to the model separately, honours opt-out and carries correction progress', async () => {
  const events=[], frames=[];
  const api=makeImageApi(async (name,args)=>{
    if(name==='generate_image')return {id:'b',state:'queued',correction_reason:args.correction_reason};
    if(name==='image_status')return {id:'b',state:'completed'};
    return {status:'completed',images:[],vision:args.auto_review?['fixture']:[]};
  },CTX,undefined,e=>events.push(e),images=>frames.push(...images));
  const result=await api.draw('change',{correction_reason:'Шарф оранжевый вместо розового'});
  assert.equal(result.vision,undefined);
  assert.equal(events.at(-1).correction_reason,'Шарф оранжевый вместо розового');
  await api.get('b',false);
  assert.deepEqual(frames,['fixture']);
});

test('hd requests native landscape pixels; sprite keeps the alpha instruction first',async()=>{
  const {run,calls}=fakeRun();
  const api=makeImageApi(run,CTX);
  await api.generate('night',{preset:'hd'});
  assert.equal(calls[0].args.width,1536);
  assert.equal(calls[0].args.height,1024);
  await api.generate('@cutout robot',{preset:'sprite'});
  assert.match(calls[1].args.prompt,/^@cutout Pixel art.*robot/);
});

test('game presets reach the ordinary request path without duplicate jobs', async () => {
  const {run,calls} = fakeRun();
  for (const preset of ['sprite','icon','draft','detail']) {
    const result = await execute(`return await $.image.generate('robot', {preset:'${preset}'})`,run,CTX);
    assert.equal(result.ok,true);
    const {args} = calls.at(-1);
    assert.equal(args.width,preset==='detail'?1024:512);
    assert.equal(args.height,args.width);
    assert.equal(args.prompt.includes('chroma key'),['sprite','icon'].includes(preset));
    assert.equal(args.preset,undefined);
  }
  const bad = await execute(`return await $.image.draw('x',{preset:'icon',width:512})`,run,CTX);
  assert.equal(bad.ok,false);
  assert.equal(calls.length,4);
});

test("draw orchestrates generate -> status -> get and returns JSON-safe images", async () => {
  const { run, calls } = fakeRun();
  const r = await execute(`return await $.image.draw("blue square", { quality: "fast" });`, run, CTX, undefined);
  assert.equal(r.ok, true);
  assert.equal(r.value.status, "completed");
  assert.equal(r.value.images[0].url.includes("image-01.png"), true);
  assert.equal(typeof r.value.images[0], "object");
  const names = calls.map((c) => c.name);
  assert.deepEqual(names, ["generate_image", "image_status", "get_images"]);
  // The session identity is injected into every underlying call.
  for (const c of calls) assert.equal(c.args.__enkiImageContext.sessionID, "s-test");
});

test("generate/edit/inputs map to the underlying runner", async () => {
  const { run, calls } = fakeRun();
  assert.equal((await execute(`return await $.image.generate("x");`, run, CTX)).ok, true);
  assert.equal((await execute(`return await $.image.edit("hair blue");`, run, CTX)).ok, true);
  assert.equal((await execute(`return await $.image.inputs();`, run, CTX)).ok, true);
  assert.deepEqual(calls.map((c) => c.name), ["generate_image", "edit_image", "image_inputs"]);
});

test("sandbox denies process/require/Function and rejects a syntax error", async () => {
  const { run } = fakeRun();
  const denied = await execute(`try { process(); return "leaked"; } catch (e) { return "denied"; }`, run, CTX);
  assert.equal(denied.value, "denied");
  const denied2 = await execute(`try { require("fs"); return "leaked"; } catch (e) { return "denied"; }`, run, CTX);
  assert.equal(denied2.value, "denied");
  const denied3 = await execute(`try { Function("return 1")(); return "leaked"; } catch (e) { return "denied"; }`, run, CTX);
  assert.equal(denied3.value, "denied");
  const bad = await execute(`return (`, run, CTX);
  assert.equal(bad.ok, false);
  assert.match(bad.error, /Синтаксическая ошибка/);
});

test("oversized code is rejected before execution", async () => {
  const { run } = fakeRun();
  const r = await execute(`return "${"a".repeat(CODE_MAX_BYTES + 100)}";`, run, CTX);
  assert.equal(r.ok, false);
  assert.match(r.error, /слишком большой/i);
});

test("counts surrounding whitespace toward the wire code limit", async () => {
  const { run, calls } = fakeRun();
  const result = await execute(" ".repeat(CODE_MAX_BYTES) + 'return await $.image.inputs();', run, CTX);
  assert.equal(result.ok, false);
  assert.deepEqual(calls, []);
});

test("enforces cancellation without returning a late tool result", async () => {
  const controller = new AbortController();
  let started;
  const dispatch = new Promise(resolve => { started = resolve; });
  let received;
  const answer = execute('return await $.image.inputs();', async (_name, _args, signal) => {
    received = signal; started(); return new Promise(() => {});
  }, CTX, controller.signal);
  await dispatch;
  controller.abort();
  const outcome = await Promise.race([answer, new Promise(resolve => setTimeout(() => resolve("hung"), 250))]);
  assert.deepEqual(outcome, {ok:false,error:"Действие отменено."});
  assert.equal(received.aborted, true);
});

test('missing delegated image context has a specific safe diagnostic and no replay',async()=>{
  let attempts=0;
  const api=makeImageApi(async()=>{attempts++;throw Object.assign(Error('private internal location'),{code:'ENOENT'});},CTX);
  await assert.rejects(api.generate('fixture'),e=>{assert.match(e.message,/контекст изображений этого чата/);assert.doesNotMatch(e.message,/private internal location/);return true;});
  assert.equal(attempts,1);
});

test("keeps host errors private and uses a strict receiver", async () => {
  const { run } = fakeRun();
  assert.deepEqual(await execute('return this === undefined;', run, CTX), {ok:true,value:true});
  const failure = await execute('return await $.image.inputs();', async () => { throw Error("fixture private internal location"); }, CTX);
  assert.equal(failure.ok, false);
  assert.doesNotMatch(failure.error, /private internal location/);
  assert.match(failure.error, /сервис изображений/i);
});

test("blocks dynamic code and module loading and discards changes to realm prototypes", async () => {
  const { run, calls } = fakeRun();
  const result = await execute(`
    let indirectCode = false, moduleLoaded = false;
    try { eval('1 + 1'); indirectCode = true; } catch {}
    try { await import('node:path'); moduleLoaded = true; } catch {}
    Object.prototype.fixtureMarker = true;
    return [indirectCode, moduleLoaded, typeof process, typeof fetch, ({}).fixtureMarker,
      typeof ArrayBuffer, typeof SharedArrayBuffer, typeof Uint8Array, typeof WebAssembly,
      Object.getPrototypeOf($.image.inputs).constructor === Function];
  `, run, CTX);
  assert.deepEqual(result, {
    ok: true,
    value: [false, false, "undefined", "undefined", true, "undefined", "undefined", "undefined", "undefined", true],
  });
  assert.deepEqual(await execute("return typeof ({}).fixtureMarker;", run, CTX), { ok: true, value: "undefined" });
  assert.equal({}.fixtureMarker, undefined);
  assert.deepEqual(calls, []);
});

test("gives a bounded error for compute time, waiting deadline, and oversized UTF-8 JSON", async () => {
  const { run } = fakeRun();
  const compute = await execute("for (;;) {}", run, CTX);
  assert.match(compute.error, /лимит вычислений/);
  const stopWaiting = await execute("return await new Promise(() => {});", run, CTX, undefined, { timeoutMs: 200 });
  assert.match(stopWaiting.error, /лимита времени/);
  const exact = await execute(`return 'a'.repeat(${RESULT_MAX_BYTES - 2});`, run, CTX);
  assert.equal(Buffer.byteLength(JSON.stringify(exact.value)), RESULT_MAX_BYTES);
  const tooBig = await execute(`return 'я'.repeat(${RESULT_MAX_BYTES / 2});`, run, CTX);
  assert.match(tooBig.error, /Результат слишком большой/);
  const serviceTooBig = await execute("return await $.image.inputs();", async () => ({ value: "x".repeat(RESULT_MAX_BYTES) }), CTX);
  assert.match(serviceTooBig.error, /Результат слишком большой/);
});

test("forwards the service's step, percent and phase while draw waits", async () => {
  const observed = [];
  const api = makeImageApi(async name => {
    if (name === "generate_image") return { id: "job-1", state: "queued" };
    if (name === "image_status") return { id: "job-1", state: "completed", progress: { phase: "done", step: 4, steps: 4, percent: 100 } };
    return { status: "completed", images: [] };
  }, CTX, undefined, event => observed.push(event));
  await api.draw("fixture");
  assert.equal(observed.length, 2);
  assert.deepEqual(observed[1].progress, { phase:"done", step:4, steps:4, percent:100 });
});

test("delivers every distinct phase inside the long poll and keeps Vision outside script data", async () => {
  const observed = [], vision = [];
  const api = makeImageApi(async (name, _args, _signal, onStatus) => {
    if (name === "generate_image") return { id: "job-1", state: "queued" };
    if (name === "image_status") {
      onStatus({ id: "job-1", state: "running", progress: { phase: "sampling", step: 2, steps: 4, percent: 50 } });
      return { id: "job-1", state: "completed", progress: { phase: "done", step: 4, steps: 4, percent: 100 } };
    }
    return { status: "completed", images: [], vision: ["fixture"] };
  }, CTX, undefined, event => observed.push(event), images => vision.push(...images));
  assert.equal((await api.draw("fixture", { include_vision: true })).vision, undefined);
  assert.deepEqual(observed[1].progress, { phase: "sampling", step: 2, steps: 4, percent: 50 });
  assert.deepEqual(vision, ["fixture"]);
});

test("a thrown SDK error is reported as an error", async () => {
  const run = async (name) => {
    if (name === "generate_image") return {};
    throw new Error("unexpected");
  };
  const r = await execute(`return await $.image.draw("x");`, run, CTX);
  assert.equal(r.ok, false);
  assert.match(r.error, /не вернул задание/);
});

test("makeImageApi is re-usable outside the sandbox for direct tests", async () => {
  const { run, calls } = fakeRun();
  const api = makeImageApi(run, CTX, undefined);
  const job = await api.generate("x", { request_key: "k1" });
  assert.equal(job.id, "job-1");
  assert.equal(calls[0].args.request_key, "k1");
});

test("codemode receives the same image environment as enki-images", () => {
  const base = { envKeys: ["ENKI_IMAGE_API_KEY"], bearer: false };
  const env = { ENKI_IMAGE_API_KEY: "k", MESH_CAPABILITIES_COMMAND: "/Applications/Enki.app/Contents/MacOS/enki" };
  for (const id of ["enki-images", "codemode"]) {
    const out = stdioEnvironment({ ...base, id, kind: "stdio", command: "/bin/true", args: [] }, env);
    assert.equal(out.ENKI_IMAGE_API_KEY, "k");
    assert.equal(out.MESH_CAPABILITIES_COMMAND, "/Applications/Enki.app/Contents/MacOS/enki");
  }
  // A declared key that is missing must fail closed, never half-configure.
  assert.throws(() => stdioEnvironment({ ...base, id: "codemode", kind: "stdio", command: "/bin/true", args: [] }, {}), /Required environment variable is missing/);
});

