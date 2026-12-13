// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { prepareAttachments } from '../src/attachments/prepare';
import { convertFile } from '../src/attachments/helper';
import { convertPdfLocally } from '../src/attachments/pdfLocal';
import { transcribeAudio } from '../src/voice/asr';
vi.mock('../src/attachments/helper',()=>({convertFile:vi.fn()}));
vi.mock('../src/attachments/pdfLocal',()=>({convertPdfLocally:vi.fn()}));
vi.mock('../src/voice/asr',()=>({transcribeAudio:vi.fn()}));
afterEach(()=>vi.resetAllMocks());
const prepare=(name:string, image=false, controller=new AbortController())=>prepareAttachments([{name,id:name,mime:'',blob:new Blob(['test']),size:4}],{id:'test',providerID:'test',name:'test',capabilities:{input:{text:true,image}}},'',{endpoint:'',model:'',language:''},controller.signal);
const chunk={label:'00:00–02:00',mime:'audio/mp4',data:'AQID'};
const empty={text:'',audio:[],images:[],notes:[]};
function decode(part:Awaited<ReturnType<typeof prepare>>[number]) {
  if(part.type!=='file') throw Error('missing file');
  return new TextDecoder().decode(Uint8Array.from(atob(part.url.split(',')[1]),c=>c.charCodeAt(0)));
}
it.each(['audio','video'] as const)('transcribes %s with no frames before validating text',async kind=>{
  vi.mocked(convertFile).mockResolvedValue({...empty,kind,audio:[chunk,{...chunk,label:'02:00–02:03'}]});
  vi.mocked(transcribeAudio).mockResolvedValueOnce('Начало').mockResolvedValueOnce('Конец');
  const [part]=await prepare(kind==='video'?'example.mov':'example.wav');
  expect(decode(part)).toContain('[00:00–02:00] Начало\n[02:00–02:03] Конец');
  expect(decode(part)).not.toMatch(/страниц|документа/);
});
it('labels unavailable visual evidence and does not send a video to ASR',async()=>{
  vi.mocked(convertFile).mockResolvedValue({...empty,kind:'video',audio:[chunk],images:[{label:'00:01',mime:'image/jpeg',data:'AA=='}]});
  vi.mocked(transcribeAudio).mockResolvedValue('Речь');
  const result=await prepare('test.mov');
  expect(result).toHaveLength(1); expect(decode(result[0])).toContain('Кадры не переданы');
  const [audio]=vi.mocked(transcribeAudio).mock.calls[0]; expect(audio.type).toBe('audio/mp4');expect(audio.size).toBe(3);
});
it('reports the failing interval, does not retry or submit a partial transcript',async()=>{
  vi.mocked(convertFile).mockResolvedValue({...empty,kind:'audio',audio:[chunk,{...chunk,label:'02:00–04:00'},chunk]});
  vi.mocked(transcribeAudio).mockResolvedValueOnce('начало').mockRejectedValueOnce(Error('offline'));
  await expect(prepare('test.wav')).rejects.toThrow(/02:00–04:00.*offline/);
  expect(transcribeAudio).toHaveBeenCalledTimes(2);
});
it('applies independent module options without leaking disabled sound or page images',async()=>{
  const run=(name:string)=>prepareAttachments([{id:name,name,mime:'',blob:new Blob(['test']),size:4}],{id:'m',name:'m',providerID:'p',capabilities:{input:{text:true,image:true}}},'',{endpoint:'',language:'',model:''},new AbortController().signal,undefined,undefined,{modules:{video:false,audio:false,pdf:false,office:false}});
  await expect(run('speech.wav')).rejects.toThrow(/отключено/);
  await expect(run('notes.docx')).rejects.toThrow(/отключено/);
  expect(convertFile).not.toHaveBeenCalled();
  const images=[{label:'X',data:'AA==',mime:'image/jpeg'}];
  vi.mocked(convertFile).mockResolvedValueOnce({...empty,kind:'video',images,audio:[chunk]}).mockResolvedValueOnce({...empty,kind:'pdf',images,text:'Text'});
  expect(await run('demo.mp4')).toHaveLength(2);
  expect(transcribeAudio).not.toHaveBeenCalled();
  expect(await run('demo.pdf')).toHaveLength(1);
});
it('uses built-in PDF reader on empty helper success',async()=>{
  vi.mocked(convertFile).mockResolvedValue({...empty,kind:'pdf'});
  vi.mocked(convertPdfLocally).mockResolvedValue({...empty,kind:'pdf',text:'Страница 31: итог'});
  expect(decode((await prepare('test.pdf'))[0])).toContain('Страница 31: итог');
});
it('does not restart conversion after cancellation',async()=>{
  const c=new AbortController(); vi.mocked(convertFile).mockImplementation(async()=>{c.abort();throw Error('offline');});
  await expect(prepare('test.pdf',false,c)).rejects.toMatchObject({name:'AbortError'});
  expect(convertPdfLocally).not.toHaveBeenCalled();
});
