import { afterEach, expect, it, vi } from "vitest";
import {
  defaultAsr,
  getAsrKey,
  setAsrKey,
  transcribeAudio,
  validateAsr,
} from "../src/voice/asr";
afterEach(() => vi.unstubAllGlobals());
it("validates exact ASR endpoint and prevents key reuse at another host", () => {
  expect(validateAsr(defaultAsr)).toBeNull();
  expect(validateAsr({...defaultAsr, endpoint: ""})).toBeTruthy();
  expect(
    validateAsr({
      ...defaultAsr,
      endpoint: "http://192.168.31.71:8000/v1/audio/transcriptions",
    }),
  ).toBeNull();
  expect(
    validateAsr({
      ...defaultAsr,
      endpoint: "http://external.example/v1/audio/transcriptions",
    }),
  ).toBeTruthy();
  expect(
    validateAsr({
      ...defaultAsr,
      endpoint: "https://user:secret@api.example/v1/audio/transcriptions",
    }),
  ).toBeTruthy();
  setAsrKey("https://a.example/v1/audio/transcriptions", "secret");
  expect(getAsrKey("https://b.example/v1/audio/transcriptions")).toBe("");
});
it("posts audio as multipart and parses text, without leaking the key into persisted settings", async () => {
  vi.stubGlobal("window", {});
  const fetch = vi
    .fn()
    .mockResolvedValue({ ok: true, json: async () => ({ text: " Привет " }) });
  vi.stubGlobal("fetch", fetch);
  const settings = {
    ...defaultAsr,
    endpoint: "https://a.example/v1/audio/transcriptions",
  };
  setAsrKey(settings.endpoint, "fixture-key");
  expect(
    await transcribeAudio(
      new Blob(["test"], { type: "audio/mp4" }),
      settings,
      new AbortController().signal,
    ),
  ).toBe("Привет");
  const req = fetch.mock.calls[0][1];
  expect(req.body.get("model")).toBe("gigaam-v3-e2e-rnnt");
  expect(req.body.get("file").name).toBe("dictation.m4a");
  expect(req.headers.Authorization).toBe("Bearer fixture-key");
  expect(JSON.stringify(settings)).not.toContain("fixture-key");
});
it("rejects empty recordings, canceled requests and missing transcript", async () => {
  vi.stubGlobal("window", {});
  const settings = {
    ...defaultAsr,
    endpoint: "https://a.example/v1/audio/transcriptions",
  };
  await expect(
    transcribeAudio(new Blob([]), settings, new AbortController().signal),
  ).rejects.toThrow("пуста");
  const c = new AbortController();
  c.abort();
  await expect(
    transcribeAudio(new Blob(["x"]), settings, c.signal),
  ).rejects.toThrow("Отменено");
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) }),
  );
  await expect(
    transcribeAudio(new Blob(["x"]), settings, new AbortController().signal),
  ).rejects.toThrow("не вернул");
});

it('only accepts a complete GigaAM VAD rejection for a nonempty decoded clip',async()=>{
 vi.stubGlobal('window',{});
 const base={text:'',model:'GigaAM-v4 e2e RNN-T Q8_0',chunks:0,duration_seconds:1,vad_tail_removed_seconds:1};
 const onNonSpeech=vi.fn();
 for(const override of [{chunks:1},{model:'unknown'},{duration_seconds:0},{vad_tail_removed_seconds:.9},{chunks:null},{text:'слово'},{}]){
   vi.stubGlobal('fetch',vi.fn().mockResolvedValue({ok:true,json:async()=>({...base,...override})}));
   await transcribeAudio(new Blob(['noise']),defaultAsr,new AbortController().signal,{allowEmpty:true,onNonSpeech});
   expect(onNonSpeech).toHaveBeenCalledTimes(Object.keys(override).length?0:1);
 }
});
it('accepts a real empty transcript only for silence in progressive dictation',async()=>{
 vi.stubGlobal('window',{});vi.stubGlobal('fetch',vi.fn().mockResolvedValue({ok:true,json:async()=>({text:''})}));
 const blob=new Blob(['silence'],{type:'audio/webm'}),signal=new AbortController().signal;
 await expect(transcribeAudio(blob,defaultAsr,signal,{allowEmpty:true})).resolves.toBe('');
 await expect(transcribeAudio(blob,defaultAsr,signal)).rejects.toThrow('не вернул');
});

it('keeps genuine HTTP failures visible without blaming credentials for audio errors',async()=>{
 vi.stubGlobal('window',{});
 for (const [status, hint] of [[400,'аудиофрагмент'],[401,'ключ'],[503,'Ошибка сервиса']] as const) {
  vi.stubGlobal('fetch',vi.fn().mockResolvedValue({ok:false,status}));
  await expect(transcribeAudio(new Blob(['fixture']),defaultAsr,new AbortController().signal,{allowEmpty:true})).rejects.toThrow(hint);
 }
});
