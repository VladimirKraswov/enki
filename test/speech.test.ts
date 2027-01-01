// @vitest-environment jsdom
import {afterEach,expect,it,vi} from 'vitest';
import {reader,saveLexicon} from '../src/voice/pronunciation';
import {options,phrases,saveSpeech,speak,speechStatus,stopSpeech} from '../src/voice/tts';
const invoke=vi.hoisted(()=>vi.fn());
vi.mock('@tauri-apps/api/core',()=>({invoke}));
const nodes:{onended:null|(()=>void);start:ReturnType<typeof vi.fn>}[]=[];
class Context {
 currentTime=10;destination={};async resume(){} async close(){}
 async decodeAudioData(){return {duration:3};}
 createBufferSource(){const node={start:vi.fn(),connect:vi.fn(),onended:null};nodes.push(node);return node;}
}
afterEach(()=>{stopSpeech();vi.unstubAllGlobals();invoke.mockReset();nodes.length=0;localStorage.clear();});
it('uses a device-local voice and rejects invalid persisted engines',()=>{
 const original=options();expect(original).toEqual({engine:'silero',voice:'xenia',rate:100});
 saveSpeech({engine:'rhvoice',voice:'anna',rate:125});expect(options().voice).toBe('anna');
 saveSpeech({engine:'silero',voice:'anna',rate:125});expect(options()).toEqual(original);
});
it('starts with a short clause and preserves Unicode, numbers and link labels',()=>{
 const text='Ширина 12,5 миллиметра. '+ 'Тест𐐀'.repeat(200);
 const parts=[...phrases(text)];expect(parts[0].length).toBeLessThanOrEqual(100);expect(parts.every(x=>x.length<=250&&!/[\uD800-\uDBFF]$/.test(x))).toBe(true);
 expect(parts.join('').replace(/ /g,'')).toBe(('Ширина двенадцать целых пять десятых миллиметра. '+'Тест𐐀'.repeat(200)).replace(/ /g,''));
 expect([...phrases('## **Сводка**\n[Текст](https://example.com)\n---')]).toEqual(['Сводка','Текст']);
});
it('reads dimensions, overrides whole terms, removes markdown noise without changing digits',()=>{
 const read=reader('Enki = Энки тест\nC++ = си плюс плюс');
 expect(read('Enki 🌿 CPU 12,5 мм. 11% и 21%')).toBe('Энки тест си пи ю двенадцать целых пять десятых миллиметра. одиннадцать процентов и двадцать один процент');
 expect(read('C++: 120×80 мм. MyEnki')).toBe('си плюс плюс: сто двадцать на восемьдесят миллиметров. MyEnki');
 expect(read('−12 °C, 32% и 8 ГБ')).toBe('минус двенадцать градусов Цельсия, тридцать два процента и восемь гигабайт');
 expect(read('2.0.354 и 22001 мс')).toBe('два точка ноль точка триста пятьдесят четыре и двадцать две тысячи одна миллисекунда');
 expect(()=>saveLexicon('слово = ещё\nСлово = дубль')).toThrow('повтор');
 expect(()=>saveLexicon('слово = <break>')).toThrow('Строка');
});
it('plays before fetching the next chunk, schedules gapless and bounds lookahead',async()=>{
 vi.stubGlobal('AudioContext',Context);invoke.mockResolvedValue(new ArrayBuffer(2));
 const task=speak('chat:test','Первая\nВторая\nТретья');
 await vi.waitFor(()=>expect(nodes).toHaveLength(2));
 expect(invoke).toHaveBeenCalledTimes(2);expect(nodes[0].start.mock.invocationCallOrder[0]).toBeLessThan(invoke.mock.invocationCallOrder[1]);
 expect(nodes[1].start).toHaveBeenCalledWith(13);nodes[0].onended!();await vi.waitFor(()=>expect(nodes).toHaveLength(3));
 expect(nodes[2].start).toHaveBeenCalledWith(16);nodes[1].onended!();nodes[2].onended!();await task;expect(speechStatus()).toBeNull();
});
it('late synthesis cannot play or resume after stop',async()=>{
 vi.stubGlobal('AudioContext',Context);let resolve!:()=>void;invoke.mockReturnValue(new Promise<void>(r=>{resolve=r;}));
 const task=speak('chat:test','Первая\nВторая');await vi.waitFor(()=>expect(invoke).toHaveBeenCalledTimes(1));stopSpeech();resolve();await task;
 expect(nodes).toHaveLength(0);expect(invoke).toHaveBeenCalledTimes(1);expect(speechStatus()).toBeNull();
});
it('exposes service errors and permits another click',async()=>{
 vi.stubGlobal('AudioContext',Context);invoke.mockRejectedValue('Без связи');await speak('chat:test','Текст');expect(speechStatus()?.error).toBe('Без связи');stopSpeech();expect(speechStatus()).toBeNull();
});
