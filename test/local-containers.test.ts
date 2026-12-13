// @vitest-environment jsdom
import { expect,it } from 'vitest';
import { ZipWriter,Uint8ArrayReader,Uint8ArrayWriter } from '@zip.js/zip.js/lib/zip-native.js';
import { inventory,officeText } from '../src/attachments/containers';
import { fileKind } from '../src/attachments/prepare';
import { samplePages } from '../src/attachments/pdfLocal';
async function zip(entries:Record<string,string>) {
  const writer = new ZipWriter(new Uint8ArrayWriter(),{useWebWorkers:false});
  for(const [path,text] of Object.entries(entries)) await writer.add(path,new Uint8ArrayReader(new TextEncoder().encode(text)));
  return new Blob([await writer.close()]);
}
const signal = new AbortController().signal;
it('reads only the main document, preserves Unicode and never interprets macros or linked content',async()=>{
  const doc = await zip({'word/document.xml':'<w:document xmlns:w="urn:word"><w:p><w:r><w:t>Сумма </w:t></w:r><w:r><w:t>42</w:t></w:r></w:p><w:p><w:t>Проверка</w:t></w:p></w:document>','word/vbaProject.bin':'DO NOT INCLUDE'});
  expect(fileKind({name:'FILE.DOCX',mime:'application/zip'})).toBe('office');
  const result=await officeText(doc,'sample.docx',signal);
  expect(result).toContain('Сумма 42\nПроверка'); expect(result).not.toContain('DO NOT INCLUDE');
});
it('maps sheet cells to shared strings, inline values and cached results without running formulas',async()=>{
  const doc=await zip({'xl/sharedStrings.xml':'<sst><si><t>Цена</t></si></sst>','xl/worksheets/sheet1.xml':'<worksheet><row><c r="A1" t="s"><v>0</v></c><c r="B1"><f>SECRET()</f><v>12</v></c><c r="C1" t="inlineStr"><is><t>руб.</t></is></c></row></worksheet>'});
  const result=await officeText(doc,'sample.xlsx',signal);
  expect(result).toContain('A1: Цена\nB1: 12\nC1: руб.'); expect(result).not.toContain('SECRET');
});
it('orders slide parts numerically and refuses DTDs and over-budget XML',async()=>{
  const doc=await zip({'ppt/slides/slide10.xml':'<p><t>ten</t></p>','ppt/slides/slide2.xml':'<p><t>two</t></p>'});
  expect(await officeText(doc,'sample.pptx',signal)).toMatch(/two[\s\S]+ten/);
  await expect(officeText(await zip({'word/document.xml':'<!DOCTYPE r><r/>'}),'test.docx',signal)).rejects.toThrow('DTD');
  await expect(officeText(await zip({'word/document.xml':'x'.repeat(8*1024*1024+1)}),'test.docx',signal)).rejects.toThrow('8 МиБ');
});
it('limits ZIP inventory, keeps content out and respects cancellation',async()=>{
  const doc=await zip(Object.fromEntries(Array.from({length:45},(_,i)=>[`item-${i}.txt`,'SECRET'])));
  const list=await inventory(doc,signal); expect(list?.files).toBe(45); expect(list?.names).toHaveLength(40);
  expect(list?.partial).toBe(true); expect(JSON.stringify(list)).not.toContain('SECRET');
  await expect(inventory(doc,AbortSignal.abort())).rejects.toMatchObject({name:'AbortError'});
});
it('samples scans first and covers the end of long PDFs',()=>{
  const pages=samplePages(72,[3,45]); expect(pages).toHaveLength(12); expect(pages).toEqual(expect.arrayContaining([1,3,45,72]));
  expect(samplePages(50,Array.from({length:50},(_,i)=>i+1)).at(-1)).toBe(50);
});
