// Code Mode's `$.image` must tolerate the shapes a model actually produces and
// never bury the image files under oversized vision payloads.
import { expect, it } from "vitest";
import { makeImageApi, imageProgress } from "../src-tauri/resources/shared/codemode-core.mjs";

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

it("keeps the measured ETA in the progress it reports", () => {
  const reported = imageProgress({
    id: "j-eta", state: "running", width: 1024, height: 1024,
    progress: { phase: "sampling", step: 6, steps: 40, percent: 15, eta_seconds: 42 },
  });
  // The live card shows a measured ETA or nothing at all — dropping the field here
  // was enough to make Code Mode generations look silent while they really ran.
  expect(reported).toMatchObject({ progress: { phase: "sampling", step: 6, steps: 40, percent: 15, eta_seconds: 42 } });
  const damaged = imageProgress({ id: "j-eta", state: "running", progress: { phase: "sampling", eta_seconds: "42" } });
  expect(damaged?.progress?.eta_seconds).toBeUndefined();
  // The flag that an intermediate frame exists travels the same way, or the live
  // card never learns that a coarse picture is ready.
  const framed = imageProgress({ id: "j-eta", state: "running", progress: { phase: "sampling", preview: true } });
  expect(framed?.progress?.preview).toBe(true);
  expect(imageProgress({ id: "j-eta", state: "running", progress: { phase: "sampling" } })?.progress?.preview).toBeUndefined();
});

it("hands back a slow job with its numbers instead of waiting to be killed", async () => {
  const streamed: any[] = [];
  const api3 = makeImageApi(async (name: string) => {
    if (name === "generate_image") return { id: "j-slow", state: "running" };
    if (name === "image_status")
      return { id: "j-slow", state: "running", progress: { phase: "sampling", step: 2, steps: 40, percent: 5, eta_seconds: 600 } };
    return {};
  }, { sessionID: "s", directory: "/d" }, undefined as never, (status: unknown) => streamed.push(status));
  const result = await api3.draw("x", { quality: "best" });
  expect(result.state).toBe("pending");
  expect(result.progress).toMatchObject({ percent: 5, eta_seconds: 600 });
  expect(result.note).toMatch(/600 с/);
  // The job is not cancelled: the id and the ETA reach both the agent and the card.
  expect(result.id).toBe("j-slow");
  expect(streamed.at(-1)).toMatchObject({ id: "j-slow", progress: { eta_seconds: 600 } });
  // A timeout must not be answered with a second generation, so the answer says so.
  expect(result.note).toContain("request_key");
});

it("passes the format hint through when an id was retyped badly", async () => {
  const api4 = makeImageApi(async () => {
    throw Error("Некорректный идентификатор задания: нужен UUID из 36 символов (8-4-4-4-12) без пробелов");
  }, { sessionID: "s", directory: "/d" }, undefined as never);
  await expect(api4.status("6c9f… 1234")).rejects.toThrow(/без пробелов/);
});

it("does not hide the reason that the owner can act on", async () => {
  // Отказ сертификата, упавший движок и пропавший интернет — разные беды.
  const api5 = makeImageApi(async () => {
    throw Error("Движок генерации не отвечает. Задание не создано; повторите позже.");
  }, { sessionID: "s", directory: "/d" }, undefined as never);
  await expect(api5.draw("баннер")).rejects.toThrow(/Причина: Движок генерации не отвечает/);
  const tls = makeImageApi(async () => {
    throw Object.assign(TypeError("fetch failed"), {
      cause: Object.assign(Error("self-signed certificate"), { code: "DEPTH_ZERO_SELF_SIGNED_CERT" }),
    });
  }, { sessionID: "s", directory: "/d" }, undefined as never);
  await expect(tls.draw("баннер")).rejects.toThrow(/сертификат генератора не доверен.*запрос не был отправлен/);
  // Внутренности хоста по-прежнему приватны (тот же контракт в shared/test/codemode.test.mjs).
  const private5 = makeImageApi(async () => {
    throw Error("fixture private internal location /Users/secret/path");
  }, { sessionID: "s", directory: "/d" }, undefined as never);
  await expect(private5.draw("баннер")).rejects.toThrow(/не выполнил запрос/);
  await expect(private5.draw("баннер")).rejects.not.toThrow(/private internal location/);
});
