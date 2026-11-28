import { test } from "node:test";
import assert from "node:assert/strict";
import { execute, makeImageApi, CODE_MAX_BYTES } from "../codemode-core.mjs";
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

