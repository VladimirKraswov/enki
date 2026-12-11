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

it('pages long results, finds OCR and attaches only the chosen frame without trimming the transcript', async () => {
  const speech = Array.from({length: 61}, (_,i)=>({startMs:i*1000,endMs:i*1000+500,text:`Строка ${i}`}));
  const frames = ['Начало','ИТОГО'].map((text,i)=>({atMs:(i+1)*1000,text,data:'data:image/jpeg;base64,/9j/'}));
  fake.native.mockImplementation(async cmd=>cmd==='media_analysis_run'?{name:'long.mp4',durationMs:61000,video:true,audio:true,speechProcessed:true,notes:[],speech,frames}:null);
  await act(async()=>root.render(createElement(MediaAnalysis,{initialPath:'/tmp/long.mp4',scope:'scope-A',canAttach:()=>true,close:vi.fn()})));
  await act(async()=>pick('Разобрать локально').click());
  const rows=()=>node.querySelectorAll('.media-analysis-timeline li');
  expect(rows()).toHaveLength(30);await act(async()=>pick('Далее').click());expect(rows()[0].textContent).toContain('Строка 28');
  const search=node.querySelector<HTMLInputElement>('input[type=search]')!;
  await act(async()=>{Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(search,'итого');search.dispatchEvent(new Event('input',{bubbles:true}));});
  expect(rows()).toHaveLength(1);expect(rows()[0].textContent).toContain('ИТОГО');
  await act(async()=>rows()[0].querySelector('input')!.click());await act(async()=>pick('Добавить разбор в черновик').click());
  const [scope,files]=fake.add.mock.calls[0];expect(scope).toBe('scope-A');expect(files.map((f:File)=>f.name)).toEqual(['long.mp4.разбор.txt','кадр-02.jpg']);
  const reader=new FileReader();const text=await new Promise<string>(resolve=>{reader.onload=()=>resolve(String(reader.result));reader.readAsText(files[0]);});expect(text).toContain('Строка 60');expect(text).not.toContain('кадр-01.jpg');expect(text).toContain('кадр-02.jpg');
});

it("does not attach to a different chat", async () => {
  await act(async () => root.render(createElement(MediaAnalysis, {initialPath:"/tmp/recording.mov", scope:"scope-A", canAttach: () => false, close:vi.fn()})));
  await act(async () => pick("Разобрать локально").click());
  expect(pick("Добавить разбор в черновик").disabled).toBe(true);
  expect(fake.add).not.toHaveBeenCalled();
});
