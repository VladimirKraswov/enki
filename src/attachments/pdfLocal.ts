import type { Conversion, HelperAsset } from './helper';
import type { PDFPageProxy } from 'pdfjs-dist';

export interface LocalPdfOptions {
  maxPages?: number;
  renderPage?: (page: PDFPageProxy) => Promise<string | null>;
  signal?: AbortSignal;
  progress?: (label: string) => void;
  images?: boolean;
}

async function jpeg(page: PDFPageProxy) {
  const base = page.getViewport({ scale: 1 });
  const viewport = page.getViewport({ scale: Math.min(2, 1400 / base.width, 1800 / base.height) });
  const canvas = document.createElement('canvas');
  try {
    canvas.width = Math.ceil(viewport.width); canvas.height = Math.ceil(viewport.height);
    if (!canvas.getContext('2d')) return null;
    await page.render({ canvas, viewport }).promise;
    const url = canvas.toDataURL('image/jpeg', 0.85);
    return url.startsWith('data:image/jpeg;base64,') ? url.split(',')[1] : null;
  } finally { canvas.width = canvas.height = 0; }
}

// Text coverage is independent from the vision budget. Prefer scan pages, sampling across the document.
export function samplePages(pages: number, scans: number[]) {
  const spread = (ids: number[], n: number) => ids.length <= n ? ids : Array.from({length:n}, (_,i)=>ids[Math.round(i*(ids.length-1)/Math.max(1,n-1))]);
  const selected = new Set(spread(scans, 12));
  const others = Array.from({length:pages},(_,i)=>i+1).filter(id=>!selected.has(id));
  return [...selected,...spread(others,12-selected.size)].sort((a,b)=>a-b);
}

export async function convertPdfLocally(blob: Blob, options: LocalPdfOptions = {}): Promise<Conversion> {
  const {signal, progress} = options;
  signal?.throwIfAborted();
  const lib = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const {default: workerUrl} = await import('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url');
  lib.GlobalWorkerOptions.workerSrc = workerUrl;
  const data = new Uint8Array(await blob.arrayBuffer());
  signal?.throwIfAborted();
  const task = lib.getDocument({data, useSystemFonts:true});
  const texts: string[] = [], scans: number[] = [], images: HelperAsset[] = [];
  let chars = 0;
  try {
    const doc = await task.promise;
    const pages = Math.min(doc.numPages, options.maxPages ?? 1000);
    if (pages < doc.numPages) throw Error(`PDF содержит ${doc.numPages} стр. Разделите его на части до ${pages} страниц.`);
    for (let number=1; number<=pages; number++) {
      signal?.throwIfAborted();
      progress?.(`PDF · текст страницы ${number} из ${pages}`);
      const page = await doc.getPage(number);
      try {
        const content = await page.getTextContent();
        const text = content.items.map(item=>'str' in item ? item.str+(item.hasEOL?'\n':' ') : '').join('').replace(/[ \t]+\n/g,'\n').trim();
        if (!text) scans.push(number);
        else {
          const section = `Страница ${number}:\n${text}`;
          chars += section.length+2;
          if (chars>750_000) throw Error('PDF содержит более 750 000 символов. Разделите документ.');
          texts.push(section);
        }
      } finally { page.cleanup(); }
    }
    const notes = [`Извлечено локально. Страниц: ${pages}, с текстом: ${texts.length}, без текста: ${scans.length}.`];
    if (options.images !== false) {
      for (const number of samplePages(pages, scans)) {
        signal?.throwIfAborted();
        progress?.(`PDF · изображение страницы ${number} из ${pages}`);
        const page = await doc.getPage(number);
        try {
          const image = await (options.renderPage ?? jpeg)(page);
          if (image) images.push({label:`Страница ${number}`,mime:'image/jpeg',data:image});
        } finally { page.cleanup(); }
      }
    }
    signal?.throwIfAborted();
    if (images.length<pages) notes.push(`Приложено изображений страниц: ${images.length} из ${pages}. Не делайте выводов о непросмотренных иллюстрациях.`);
    const missing = scans.filter(n=>!images.some(i=>i.label===`Страница ${n}`));
    if (missing.length) notes.push(`Нет ни текста, ни изображения страниц: ${missing.join(', ')}. Разбор неполный.`);
    return {kind:'pdf',text:texts.join('\n\n'),images,audio:[],notes};
  } finally { await task.destroy(); }
}
