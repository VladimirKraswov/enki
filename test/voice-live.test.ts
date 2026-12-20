// @vitest-environment jsdom
import {it,expect,vi,afterEach} from 'vitest';
import {LivePreview, rollingPreview, technicalSpeech,liveKey,useLiveCapture} from '../src/voice/live';
import {defaultAsr} from '../src/voice/asr';
import {VoiceTiming} from '../src/voice/segmenter';
const invoke=vi.hoisted(()=>vi.fn());
vi.mock('@tauri-apps/api/core',()=>({invoke}));
afterEach(()=>{localStorage.clear();vi.unstubAllGlobals();vi.clearAllMocks();});
it('requires this device, explicit opt-in and the default Russian service',async()=>{
  vi.stubGlobal('__TAURI_INTERNALS__',{});
  expect(await useLiveCapture(defaultAsr)).toBe(false);
  localStorage.setItem(liveKey,'1');
  expect(await useLiveCapture({...defaultAsr,endpoint:'https://other.invalid/audio/transcriptions'})).toBe(false);
  expect(invoke).not.toHaveBeenCalled();
  invoke.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  expect(await useLiveCapture(defaultAsr)).toBe(false);
  expect(await useLiveCapture(defaultAsr)).toBe(true);
  expect(invoke).toHaveBeenCalledWith('giga_preview_available');
});
it('formats technical terms, not paths, literals or ambiguous words',()=>{
  expect(technicalSpeech('Проверь CICD и эмсипи, пи си ай экспресс.')).toBe('Проверь CI/CD и MCP, PCI Express.');
  expect(technicalSpeech('фри кад, эм си пи сервер и docker compose.')).toBe('FreeCAD, MCP-сервер и Docker Compose.');
  const literal='Экспресс. «эмсипи» `cicd` /tmp/cicd cicd.json https://a/cicd _cicd';
  expect(technicalSpeech(literal)).toBe(literal);
});
it('keeps an earlier phrase visible as the audio window moves, without guessing on repeated anchors',()=>{
  expect(rollingPreview('Сначала проверь подключение к серверу','подключение к серверу и порт')).toBe('Сначала проверь подключение к серверу и порт');
  expect(rollingPreview('раз два три раз два три','раз два три четыре')).toBe('раз два три четыре');
  expect(rollingPreview('Слышал','Услышал.')).toBe('Услышал.');
});
it('two independent taps, bounded in-flight count, no stale replies on rotation or stop',async()=>{
  const replies:Array<(s:string)=>void>=[];
  const send=vi.fn(async (_audio:Blob)=>new Promise<string>(resolve=>replies.push(resolve)));
  const show=vi.fn(),a=new LivePreview(show,send),b=new LivePreview(show,send);
  const audio=new Float32Array(22050).fill(0.3);
  a.begin('a');b.begin('b');
  for(let i=0;i<12;i++){a.feed(audio,44100);b.feed(audio,44100);}
  expect(send).toHaveBeenCalledTimes(2);expect(send.mock.calls[0][0].size).toBe(32044);
  a.begin('next'); replies[0]('old');replies[1]('эмсипи');
  await vi.waitFor(()=>expect(show.mock.calls).toEqual([[{id:'b',text:'MCP'}]]));
  b.feed(audio,44100);expect(send.mock.calls[2][0].size).toBe(192044);
  b.close();replies[2]('late');a.close();await new Promise(resolve=>setTimeout(resolve,5));expect(show).toHaveBeenCalledTimes(1);
});
it('flushes the latest voiced preview after a slow reply even when speech has stopped',async()=>{
  const replies:Array<(s:string)=>void>=[];
  const send=vi.fn(async (_audio:Blob)=>new Promise<string>(resolve=>replies.push(resolve)));
  const show=vi.fn(),tap=new LivePreview(show,send);
  tap.begin('clip');tap.feed(new Float32Array(8000).fill(.1),16000);
  tap.feed(new Float32Array(8000).fill(.2),16000);tap.feed(new Float32Array(16000),16000);
  expect(send).toHaveBeenCalledOnce();replies[0]('первое');
  await vi.waitFor(()=>expect(send).toHaveBeenCalledTimes(2));replies[1]('первое второе');
  await vi.waitFor(()=>expect(show).toHaveBeenLastCalledWith({id:'clip',text:'первое второе'}));
  tap.feed(new Float32Array(16000),16000);expect(send).toHaveBeenCalledTimes(2);tap.close();
});
it('confirms short phrases earlier only in live mode',()=>{
  for(const live of [false,true]){
    const timing=new VoiceTiming(0,live);timing.sample(1100,.05);
    expect(timing.sample(1600,0).rotate).toBe(false);
    expect(timing.sample(5500,.05).rotate).toBe(false);
    if(live){
      expect(timing.sample(5600,.05).deferCut).toBe(false);
      expect(timing.sample(6600,0)).toMatchObject({rotate:true,deferCut:false,overlap:false});
      expect(timing.sample(15000,.05)).toMatchObject({rotate:true,deferCut:false,overlap:true});
    }
  }
});
