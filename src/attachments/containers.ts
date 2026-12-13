import { BlobReader, ZipReader, type FileEntry } from '@zip.js/zip.js/lib/zip-native.js';

// Inventory only: do not decompress arbitrary user ZIPs, follow links, or write paths.
export async function inventory(blob: Blob, signal: AbortSignal) {
  const reader = new ZipReader(new BlobReader(blob), {useWebWorkers:false});
  const names: string[] = [];
  let files = 0, entries = 0, encrypted = 0;
  try {
    for await (const entry of reader.getEntriesGenerator()) {
      signal.throwIfAborted();
      if (++entries > 5000) break;
      if (entry.directory) continue;
      files++;
      if (entry.encrypted) encrypted++;
      if (names.length < 40) names.push(entry.filename.replace(/[\p{Cc}\p{Cf}]/gu,'?').slice(0,120));
    }
    return {files,encrypted,names,partial:entries>5000 || files>names.length};
  } catch { signal.throwIfAborted(); return undefined; }
  finally { await reader.close(); }
}

const limit = 8 * 1024 * 1024;
const elements = (node: Document | Element, tag: string) => Array.from(node.getElementsByTagNameNS('*',tag));
const runs = (node: Element) => elements(node,'t').map(t=>t.textContent).join('');
function sheet(doc: Document, shared: string[]) {
  const lines: string[] = [];
  let size = 0;
  for (const cell of elements(doc,'c')) {
    const value = elements(cell,'v')[0]?.textContent ?? '';
    const type = cell.getAttribute('t');
    const text = type==='s' ? shared[Number(value)] ?? '[нет строки]' : type==='inlineStr' ? runs(cell) : value;
    const line = `${cell.getAttribute('r') ?? '?'}: ${text || (elements(cell,'f').length ? '[формула без результата]' : '')}`;
    size += line.length+1;
    if (size>750_000) throw Error('Слишком много текста. Разделите таблицу.');
    lines.push(line);
  }
  return lines.join('\n');
}

export async function officeText(blob: Blob, name: string, signal: AbortSignal) {
  const reader = new ZipReader(new BlobReader(blob), {useWebWorkers:false,checkSignature:true,checkOverlappingEntry:true});
  const files = new Map<string,FileEntry>();
  let total = 0, count = 0, chars = 0;
  const output: string[] = [];
  const add = (text:string) => {
    chars += text.length+1;
    if (chars>750_000) throw Error('Слишком много текста. Разделите документ.');
    output.push(text);
  };
  async function xml(path: string) {
    const entry = files.get(path);
    if (!entry || entry.encrypted) throw Error(`Не удалось прочитать ${path}. Проверьте формат и защиту документа.`);
    if (entry.uncompressedSize > limit-total) throw Error('Распакованный XML больше 8 МиБ. Разделите документ.');
    const decoder = new TextDecoder('utf-8',{fatal:true});
    let text = '';
    await entry.getData(new WritableStream<Uint8Array>({write(bytes){
      signal.throwIfAborted(); total += bytes.length;
      if (total>limit) throw Error('Превышен предел распаковки документа.');
      text += decoder.decode(bytes,{stream:true});
    }}),{signal});
    signal.throwIfAborted(); text += decoder.decode();
    if (/<!DOCTYPE|<!ENTITY/i.test(text)) throw Error('Документы с DTD не поддерживаются.');
    const doc = new DOMParser().parseFromString(text,'application/xml');
    if (elements(doc,'parsererror').length) throw Error('Повреждён XML документа.');
    if (doc.querySelector('p p, c c, si si, t t')) throw Error('Неожиданная вложенность XML.');
    return doc;
  }
  try {
    for await (const entry of reader.getEntriesGenerator()) {
      signal.throwIfAborted();
      if (++count>5000) throw Error('Слишком много частей в документе.');
      if (entry.directory) continue;
      if (files.has(entry.filename)) throw Error('Повторяющиеся части документа.');
      files.set(entry.filename,entry);
    }
    if (/\.docx$/i.test(name)) {
      const doc = await xml('word/document.xml');
      for (const p of elements(doc,'p')) add(runs(p));
    } else {
      const slides = /\.pptx$/i.test(name);
      const pattern = slides ? /^ppt\/slides\/slide(\d+)\.xml$/ : /^xl\/worksheets\/sheet(\d+)\.xml$/;
      const indices = [...files.keys()].filter(path=>pattern.test(path)).sort((a,b)=>a.localeCompare(b,'en',{numeric:true}));
      const shared = !slides && files.has('xl/sharedStrings.xml') ? elements(await xml('xl/sharedStrings.xml'),'si').map(runs) : [];
      for (const path of indices) {
        const doc = await xml(path);
        if (slides) {
          const paragraphs = elements(doc,'p').filter(p=>p.textContent?.trim());
          if (paragraphs.length) add(`[${path}]`);
          for (const p of paragraphs) add(runs(p));
        } else {
          const body = sheet(doc,shared);
          if (body.trim()) add(`[${path}]\n${body}`);
        }
      }
    }
    const text = output.join('\n').trim();
    if (!text) throw Error('Не найден текст документа. Для сканов используйте PDF или изображение.');
    return `Локально извлечён основной текст. Изображения и макросы не обрабатывались. Номера частей — из архива, не порядок показа. Формулы не вычислялись.\n\n${text}`;
  } finally { await reader.close(); }
}
