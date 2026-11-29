// Code Mode's `$.image` must tolerate the shapes a model actually produces and
// never bury the image files under oversized vision payloads.
import { expect, it } from "vitest";
import { makeImageApi } from "../src-tauri/resources/shared/codemode-core.mjs";

const calls: Array<{ name: string; args: any }> = [];
const run = async (name: string, args: any) => {
  calls.push({ name, args });
  if (name === "get_images") return { images: [{ name: "a.png", url: "file:///a.png" }], vision: [{ x: 1 }] };
  return { id: "job-1", state: "done" };
};
const api = makeImageApi(run, { sessionID: "s", directory: "/d" }, undefined as never);

it("accepts a job as a string id or as an object with id", async () => {
  await api.status("job-1");
  expect(calls.at(-1)!.args.job_id).toBe("job-1");
  await api.status({ id: "job-2" });
  expect(calls.at(-1)!.args.job_id).toBe("job-2");
  await api.get({ job_id: "job-3" });
  expect(calls.at(-1)!.args.job_id).toBe("job-3");
  await expect(api.status({ mode: "wait" })).rejects.toThrow(/id задания/);
});

it("returns the files and drops the vision blob", async () => {
  const result = await api.get("job-1", true);
  expect(result).toMatchObject({ images: [{ name: "a.png" }] });
  expect((result as any).vision).toBeUndefined();
});

it("waits long enough for a best-quality draw instead of aborting it", async () => {
  const api2 = makeImageApi(async (name, args) => {
    if (name === "generate_image") return { id: "j-best" };
    if (name === "image_status") return { state: "completed", step: 40, percent: 100 };
    if (name === "get_images") return { images: [{ name: "a.png", url: "file:///a.png" }] };
    return {};
  }, { sessionID: "s", directory: "/d" }, undefined as never);
  const result = await api2.draw("x", { quality: "best" });
  expect(result.images).toHaveLength(1);
});
