import { expect, it } from "vitest";
import type { ModelInfo, ProviderInfo } from "../src/api/types";
import { blindModelMessage, seeingAlternativeNote, seeingModels } from "../src/models/vision";
import { prepareAttachments } from "../src/attachments/prepare";

function model(id: string, name: string, image: boolean, kind?: "local" | "paid"): ModelInfo {
  return {
    id,
    providerID: "p",
    name,
    capabilities: { input: { text: true, image } },
    access: kind ? { state: "available", kind } : { state: "available" },
  };
}

const providers: ProviderInfo[] = [
  { id: "deepseek", models: { pro: model("pro", "DeepSeek V4 Pro", false, "paid"), flash: model("flash", "DeepSeek V4.1 Flash", true, "paid") } },
  { id: "local-qwen", models: { q: model("q", "Qwen3.8 Flash Next", true, "local") } },
  { id: "kimi", models: { k: model("k", "Kimi K3.1 Pro", true, "paid") } },
];

it("свои модели идут первыми — они дешевле и ближе", () => {
  expect(seeingModels(providers).map((m) => m.name)).toEqual(["Qwen3.8 Flash Next", "DeepSeek V4.1 Flash", "Kimi K3.1 Pro"]);
});

it("отказ называет настоящие модели, а не «не принимает изображения» вообще", () => {
  const note = seeingAlternativeNote(providers);
  expect(note).toContain("Qwen3.8 Flash Next");
  expect(note).toContain("DeepSeek V4.1 Flash");
  expect(note).toContain("Переключись");
  expect(blindModelMessage(model("pro", "DeepSeek V4 Pro", false), providers)).toMatch(/^Модель DeepSeek V4 Pro не видит изображений\. Видят: /);
});

it("когда моделей больше трёх, честное «и ещё N» вместо молчаливого обрезания", () => {
  const many: ProviderInfo[] = [{
    id: "many",
    models: Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`m${i}`, model(`m${i}`, `Видящая ${i}`, true, "paid")])),
  }];
  const note = seeingAlternativeNote(many);
  expect(note).toContain("и ещё 2");
  expect(note.match(/Видящая \d/g)?.length).toBe(3);
});

it("если видеть нечем — так и сказано", () => {
  const blind: ProviderInfo[] = [{ id: "only", models: { a: model("a", "Только текст", false) } }];
  expect(seeingModels(blind)).toEqual([]);
  expect(seeingAlternativeNote(blind)).toContain("Видящих моделей в списке нет");
});

it("пустой каталог не ломает отказ", () => {
  expect(() => seeingAlternativeNote([])).not.toThrow();
  expect(seeingModels(undefined as unknown as ProviderInfo[])).toEqual([]);
});

it("реальный отказ вложений приносит этот текст", async () => {
  const blind = model("pro", "DeepSeek V4 Pro", false);
  const png = new File([new Uint8Array([137, 80, 78, 71])], "kadr.png", { type: "image/png" });
  const asr = { endpoint: "", model: "", language: "" };
  const note = seeingAlternativeNote(providers);
  await expect(prepareAttachments(
    [{ id: "1", name: "kadr.png", mime: "image/png", size: png.size, blob: png, state: "ready" } as never],
    blind, "", asr, new AbortController().signal, () => {}, undefined,
    { imageReferences: false, blindNote: note },
  )).rejects.toThrow(new RegExp(`не принимает изображения\\..{0,10}Видят: Qwen3\\.8 Flash Next`));
});
