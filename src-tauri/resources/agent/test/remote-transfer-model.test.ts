import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { RemoteControl } from "../src/remote.ts";
import { remoteTransferModel as free, transferModelPolicy as policy } from "../src/remote/transfer-model.ts";
import type { RemoteCommand } from "../src/remote/sync.ts";

const paid = {providerID: "cloud", modelID: "paid", variant: "high"};
const signal = new AbortController().signal;
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, {recursive: true, force: true}); });
function fixture(saved: typeof paid | null, available = true, busy = false) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "enki-transfer-")); dirs.push(directory);
  const base = {id: "existing", directory, title: "Existing", model: saved, origin: {kind: "pi"}, created: 1, updated: 10};
  const create = vi.fn(({model, directory}: {model: unknown; directory: string}) => ({...base, id: "new", model, directory}));
  const submit = vi.fn(), enqueue = vi.fn();
  const runtime = {
    config: {dataDir: path.join(directory, "runtime")},
    catalog: {get: () => base, all: () => [{...base, model: paid}]}, configDefaults: () => ({model: paid}),
    modelRuntime: {getModel: (provider: string) => provider === paid.providerID || available ? {} : undefined},
    registry: {create}, dispatcher: {submit, inFlight: () => busy}, queue: {enqueue},
  };
  const remote = new RemoteControl(runtime as never);
  return {create, submit, enqueue, directory, execute: (command: RemoteCommand) => remote["execute"](command, signal)};
}

it("assigns the free model at creation and at first dispatch, not the latest chat or a supplied paid model", async () => {
  const f = fixture(paid);
  await f.execute({id:"create", kind:"session.create", session:null, payload:{directory:f.directory, prompt:"task"}});
  await f.execute({id:"handoff", kind:"session.create", session:null, payload:{directory:f.directory, prompt:"task", model:paid, modelPolicy:policy}});
  expect(f.create.mock.calls.map(([value]) => value.model)).toEqual([free, free]);
  expect(f.submit.mock.calls.map(([value]) => value.payload.model)).toEqual([free, free]);
});

it("rejects a new project before touching the filesystem when the local model is missing", async () => {
  const f = fixture(paid, false);
  await expect(f.execute({id:"create", kind:"session.create", session:null, payload:{projectName:"Fixture"}})).rejects.toThrow("Другая модель не выбрана");
  expect(f.create).not.toHaveBeenCalled(); expect(f.submit).not.toHaveBeenCalled();
});

it("preserves the existing chat's current model and variant even if the sender snapshot is stale", async () => {
  const f = fixture(paid, true, true);
  await f.execute({id:"prompt", kind:"prompt", session:"existing", payload:{text:"task", model:free, modelPolicy:policy}});
  expect(f.enqueue).toHaveBeenCalledWith("existing", f.directory, expect.objectContaining({model:paid}));
  expect(f.create).not.toHaveBeenCalled();
});

it("uses only Flash Next when the existing chat has no model and preserves explicit direct remote-control selection", async () => {
  const f = fixture(null);
  await f.execute({id:"prompt", kind:"prompt", session:"existing", payload:{text:"task", modelPolicy:policy}});
  await f.execute({id:"direct", kind:"prompt", session:"existing", payload:{text:"task", model:paid}});
  expect(f.submit.mock.calls.map(([value]) => value.payload.model)).toEqual([free, paid]);
});
