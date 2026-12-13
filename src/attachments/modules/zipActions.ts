import {BlobReader,BlobWriter,ZipReader,ZipWriter,ERR_UNSAFE_FILENAME} from '@zip.js/zip.js/lib/zip-native.js';
import {MAX_ATTACHMENT_BYTES,type DraftAttachment} from '../drafts';

// Only ordinary in-memory files. No filesystem paths, symlinks, permissions or nested expansion.
function uniqueName(path:string, seen:Set<string>) {
  const pieces = path.normalize('NFC').split('/');
  if (pieces.some(part=>!part.trim() || /^\.{1,2}$/.test(part) || /[\\:*?"<>|\p{Cc}\p{Cf}]/u.test(part)))
    throw Error('Небезопасное имя файла в ZIP.');
  const name = pieces[pieces.length-1];
  const key = name.toLowerCase();
  if (seen.has(key)) throw Error(`Повтор имени «${name}». В черновике папки не сохраняются.`);
  seen.add(key);
  return name;
}
export async function pack(files:readonly DraftAttachment[],signal:AbortSignal) {
  const writer = new ZipWriter(new BlobWriter('application/zip'),{useWebWorkers:false});
  const seen = new Set<string>();
  for (const file of files) {
    signal.throwIfAborted();
    await writer.add(uniqueName(file.name,seen),new BlobReader(file.blob),{signal});
  }
  const blob = await writer.close();
  signal.throwIfAborted();
  return [new File([blob],'Вложения.zip',{type:'application/zip'})];
}
export async function unpack(blob:Blob,signal:AbortSignal) {
  const reader = new ZipReader(new BlobReader(blob),{useWebWorkers:false,checkSignature:true,checkOverlappingEntry:true});
  const seen = new Set<string>(), files:File[] = [];
  let total=0, entries=0;
  try {
    for await (const entry of reader.getEntriesGenerator()) {
      signal.throwIfAborted();
      if (++entries>5000) throw Error('Слишком много записей в ZIP.');
      if (entry.symlink) throw Error('Символические ссылки в ZIP не поддерживаются.');
      if (entry.directory) continue;
      if (entry.encrypted) throw Error('Распаковка защищённого ZIP не поддерживается.');
      const name = uniqueName(entry.filename,seen);
      if (files.length>=12 || entry.uncompressedSize>MAX_ATTACHMENT_BYTES-total)
        throw Error('Для распаковки в черновик допустимо до 12 файлов и 50 МБ.');
      const chunks:ArrayBuffer[]=[];
      await entry.getData(new WritableStream<Uint8Array>({write(bytes){
        signal.throwIfAborted();
        total += bytes.length;
        if (total>MAX_ATTACHMENT_BYTES) throw Error('Распакованные данные превышают 50 МБ.');
        chunks.push(Uint8Array.from(bytes).buffer);
      }}),{signal});
      const file = new File(chunks,name);
      if (!file.size || file.size!==entry.uncompressedSize) throw Error('В архиве есть пустой или повреждённый файл.');
      files.push(file);
    }
    if (!files.length) throw Error('В ZIP нет файлов.');
    return files;
  } catch (error) {
    if (error instanceof Error && error.message===ERR_UNSAFE_FILENAME) throw Error('Небезопасное имя файла в ZIP.');
    throw error;
  } finally { await reader.close(); }
}
