// The local media helper decides how a video becomes frames and audio chunks.
// Pure functions only: nothing here spawns ffmpeg.
import { expect, it } from 'vitest';
// @ts-expect-error Resource module intentionally runs outside the WebView.
import { createHelper, DEFAULTS, frameTimes, parseArgs, readAudioChunks, convert, MAX_INPUT_BYTES } from '../src-tauri/resources/media-helper/helper.mjs';

it('accepts only Enki browser origins and the real client converter contract',async()=>{
 const {convertFile}=await import('../src/attachments/helper');
 const calls:string[]=[];
 const server=createHelper({...DEFAULTS,ffmpeg:'configured',ffprobe:'probe'},{runner:async(bin:string)=>{
  calls.push(bin);return {code:0,stderr:'',stdout:Buffer.from(bin==='probe'?JSON.stringify({format:{duration:1},streams:[{codec_type:'audio'}]}):'audio')};
 }});
 await new Promise<void>(ok=>server.listen(0,'127.0.0.1',ok));
 const endpoint=`http://127.0.0.1:${server.address().port}`;
 try{
  const path=endpoint+'/v1/convert?kind=audio';
  const preflight=await fetch(path,{method:'OPTIONS',headers:{Origin:'tauri://localhost','Access-Control-Request-Method':'POST','Access-Control-Request-Headers':'content-type,x-kind'}});
  expect(preflight.status).toBe(204);expect(preflight.headers.get('access-control-allow-origin')).toBe('tauri://localhost');
  expect((await fetch(path,{method:'POST',headers:{Origin:'https://untrusted.example'},body:'data'})).status).toBe(403);
  const result=await convertFile(endpoint,'audio',new Blob(['data']),new AbortController().signal);
  expect(result.audio).toHaveLength(1);expect(calls).toEqual(['probe','configured']);
 }finally{server.closeAllConnections();server.close();}
});

it('defaults describe a local helper with a bounded frame budget', () => {
  expect(DEFAULTS.port).toBe(18107);
  expect(DEFAULTS.frameMode).toBe('auto');
  expect(DEFAULTS.maxFrames).toBeGreaterThan(0);
  expect(DEFAULTS.maxFrames).toBeLessThanOrEqual(40);
  expect(MAX_INPUT_BYTES).toBe(512 * 1024 * 1024);
});

it('parses command line flags and ignores unknown ones', () => {
  const options = parseArgs(['--port', '19000', '--frameMode=off', '--maxFrames', '4', '--nonsense', 'x']);
  expect(options.port).toBe(19000);
  expect(options.frameMode).toBe('off');
  expect(options.maxFrames).toBe(4);
  expect(options.frameIntervalSec).toBe(DEFAULTS.frameIntervalSec);
  // A bad number never wins over the default.
  expect(parseArgs(['--maxFrames', 'abc']).maxFrames).toBe(DEFAULTS.maxFrames);
});

it('spreads frames over the file, never at the very start or end', () => {
  const times = frameTimes(100, { frameIntervalSec: 20, maxFrames: 5 });
  expect(times).toHaveLength(5);
  expect(times[0]).toBeGreaterThan(0);
  expect(times.at(-1)!).toBeLessThan(100);
  for (let index = 1; index < times.length; index += 1) expect(times[index]).toBeGreaterThan(times[index - 1]);
  // A short clip gets one frame, a zero budget gets none.
  expect(frameTimes(3, { frameIntervalSec: 20, maxFrames: 8 })).toHaveLength(1);
  expect(frameTimes(100, { frameIntervalSec: 20, maxFrames: 0 })).toHaveLength(0);
  expect(frameTimes(0, { frameIntervalSec: 20, maxFrames: 8 })).toHaveLength(0);
});

it('chunks audio with labels and stops on a failing encoder', async () => {
  const calls: string[][] = [];
  const runner = async (_binary: string, args: string[]) => {
    calls.push(args);
    return { code: 0, stdout: Buffer.from('audio'), stderr: '' };
  };
  const chunks = await readAudioChunks(runner, '/tmp/in.mp4', 250, 120);
  expect(chunks.map((chunk: { label: string }) => chunk.label)).toEqual(['00:00–02:00', '02:00–04:00', '04:00–04:10']);
  expect(chunks[0].mime).toBe('audio/mp4');
  expect(calls).toHaveLength(3);
  const failing = async () => ({ code: 1, stdout: Buffer.alloc(0), stderr: 'boom' });
  await expect(readAudioChunks(failing, '/tmp/in.mp4', 100, 120)).rejects.toThrow(/звук/);
});

it('keeps a subsecond tail and refuses to present a failed second segment as complete', async()=>{
  const ok = {code:0,stdout:Buffer.from('sound'),stderr:''};
  const bad = {code:1,stdout:Buffer.alloc(0),stderr:'failed'};
  const calls: string[][]=[];
  const chunks = await readAudioChunks(async (_:string,args:string[])=>{calls.push(args);return ok;},'test',120.45,120);
  expect(chunks).toHaveLength(1);
  expect(Number(calls[0][calls[0].indexOf('-t')+1])).toBeCloseTo(120.45);
  let index = 0;
  await expect(readAudioChunks(async()=>index++ ? bad : ok,'test',140,120)).rejects.toThrow(/02:00/);
});

it('uses the configured encoder and does not treat album artwork as video',async()=>{
  const calls:string[]=[];
  const runner=async(binary:string)=>{
    calls.push(binary);
    return {code:0,stderr:'',stdout:binary==='probe-fixture' ? Buffer.from(JSON.stringify({format:{duration:3},streams:[{codec_type:'audio'},{codec_type:'video',disposition:{attached_pic:1}}]})) : Buffer.from('audio')};
  };
  const result=await convert({kind:'video',bytes:Buffer.from('x'),options:DEFAULTS,runner,ffmpeg:'encoder-fixture',ffprobe:'probe-fixture'});
  expect(calls).toEqual(['probe-fixture','encoder-fixture']);
  expect(result.audio).toHaveLength(1); expect(result.images).toHaveLength(0);
});

it('reports honest notes when a video has no audio track', async () => {
  const runner = async (binary: string, args: string[]) => {
    if (binary === 'ffprobe') {
      return { code: 0, stdout: Buffer.from(JSON.stringify({ format: { duration: '12.5' }, streams: [{ codec_type: 'video', width: 640, height: 360 }] })), stderr: '' };
    }
    return { code: 1, stdout: Buffer.alloc(0), stderr: 'no stream' };
  };
  const result = await convert({ kind: 'video', bytes: Buffer.from('x'), options: DEFAULTS, runner, ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' });
  expect(result.kind).toBe('video');
  expect(result.audio).toHaveLength(0);
  expect(result.text).toBe('');
  expect(result.notes.join(' ')).toContain('звуковой дорожки нет');
});
