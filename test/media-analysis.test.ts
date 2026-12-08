// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import MediaAnalysis from "../src/components/MediaAnalysis";
import { supportedMedia } from "../src/attachments/mediaAnalysis";

const fake = vi.hoisted(() => ({ native: vi.fn(), add: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ Channel: class {} }));
vi.mock("@tauri-apps/api/webview", () => ({ getCurrentWebview: () => ({ onDragDropEvent: async () => () => {} }) }));
vi.mock("../src/capabilities/integration", () => ({ capabilityNative: fake.native }));
vi.mock("../src/attachments/drafts", () => ({ attachmentDrafts: { add: fake.add } }));
let root: Root;
let node: HTMLElement;
const pick = (text: string) => [...node.querySelectorAll("button")].find(button => button.textContent === text)!;
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  node = document.createElement("div"); document.body.append(node); root = createRoot(node);
  fake.native.mockImplementation(async (command: string) => {
    if (command === "media_analysis_status") return {whisper:true, modelName:"fixture.bin", diarization:true, speakerModels:true};
    if (command !== "media_analysis_run") throw new Error(command);
    return {name:"recording.mov", audio:true, video:true, durationMs:70_000, speechProcessed:true, notes:[],
      frames:[{atMs:1500, data:"data:image/jpeg;base64,/9j/", text:"42"}],
      speech:[{startMs:1200,endMs:3300,text:"Проверяем запись",speaker:2}]};
  });
});
afterEach(() => { act(() => root.unmount()); node.remove(); vi.unstubAllGlobals(); localStorage.clear(); });

it("accepts downloaded media and native MOV files but not playlist URLs", () => {
  for (const path of ["/tmp/Screen Recording.MOV", "C:\\test\\audio.webm", "clip.mkv", "voice.opus", "track.m4a", "sound.flac"]) expect(supportedMedia(path)).toBe(true);
  expect(supportedMedia("https://example.invalid/live.m3u8")).toBe(false);
});

it("shows local speaker and frame evidence without attaching the original or sending automatically", async () => {
  await act(async () => root.render(createElement(MediaAnalysis, {initialPath:"/tmp/recording.mov", scope:"scope-A", canAttach: scope => scope === "scope-A", close:vi.fn()})));
  expect(fake.native.mock.calls.map(call => call[0])).toEqual(["media_analysis_status"]);
  await act(async () => pick("Разобрать локально").click());
  expect(node.textContent).toContain("Спикер 2: Проверяем запись");
  expect(node.querySelector("img")?.alt).toBe("Кадр на 00:00:01");
  expect(fake.add).not.toHaveBeenCalled();
  await act(async () => pick("Добавить разбор в черновик").click());
  expect(fake.add).toHaveBeenCalledWith("scope-A", [expect.objectContaining({name:"recording.mov.разбор.txt", type:"text/plain"})]);
  expect(node.textContent).toContain("Ничего не отправлено");
});

it("does not attach to a different chat", async () => {
  await act(async () => root.render(createElement(MediaAnalysis, {initialPath:"/tmp/recording.mov", scope:"scope-A", canAttach: () => false, close:vi.fn()})));
  await act(async () => pick("Разобрать локально").click());
  expect(pick("Добавить разбор в черновик").disabled).toBe(true);
  expect(fake.add).not.toHaveBeenCalled();
});
