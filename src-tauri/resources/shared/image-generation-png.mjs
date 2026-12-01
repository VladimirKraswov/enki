// Where generated pictures live on disk and what we accept as a real PNG.
//
// Files land in `.enki/generated-images/<job id>/image-NN.png` under the working
// directory. Every path step is checked by hand (no symlink may be swapped in by
// another process), and a file is never silently overwritten: an existing result
// with different bytes is a conflict, not something to clobber.
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';

export const JOB_ID = /^[a-f0-9-]{36}$/;
/** A weak model that retyped an id usually broke it (a stray space, a truncated
 * tail), so the error says what a whole one looks like instead of just refusing. */
export const BAD_JOB_ID = 'Некорректный идентификатор задания: нужен UUID из 36 символов (8-4-4-4-12) без пробелов — скопируйте id из ответа generate целиком';
export const IMAGE_NAME = /^image-\d{2}\.png$/;
export const MAX_IMAGE_BYTES = 8 * 1048576;
const STORE = ['.enki', 'generated-images'];

const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

/** Header-only PNG check: enough to reject a proxy page or a truncated download. */
export function assertPng(bytes) {
  if (bytes.length > MAX_IMAGE_BYTES) throw Error('PNG больше 8 МБ; запросите меньший размер');
  const ok = bytes.length >= 33
    && bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
    && bytes.toString('ascii', 12, 16) === 'IHDR';
  const width = ok ? bytes.readUInt32BE(16) : 0;
  const height = ok ? bytes.readUInt32BE(20) : 0;
  if (!ok || width < 1 || height < 1 || width > 2048 || height > 2048) {
    throw Error('Сервис вернул повреждённый или слишком большой PNG');
  }
  return { width, height };
}

/** Refuse anything that could escape the store: wrong ids, symlinks, oversized files. */
async function checkedDirectory(cwd, steps) {
  const base = await fs.realpath(cwd);
  let current = base;
  for (const segment of steps) {
    current = path.join(current, segment);
    await fs.mkdir(current, { mode: 0o700 }).catch((error) => {
      if (error.code !== 'EEXIST') throw error;
    });
    const stat = await fs.lstat(current);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw Error('Папка результата не должна быть ссылкой');
  }
  return current;
}

/** Save one finished image and return its file URL. */
export async function saveImage(cwd, jobId, name, bytes) {
  if (!JOB_ID.test(jobId) || !IMAGE_NAME.test(name)) throw Error('Некорректный файл результата');
  assertPng(bytes);
  const dir = await checkedDirectory(cwd, [...STORE, jobId]);
  const dest = path.join(dir, name);
  try {
    await fs.writeFile(dest, bytes, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const stat = await fs.lstat(dest);
    const same = !stat.isSymbolicLink() && stat.size === bytes.length
      && crypto.timingSafeEqual(
        crypto.createHash('sha256').update(await fs.readFile(dest)).digest(),
        crypto.createHash('sha256').update(bytes).digest(),
      );
    if (!same) throw Error('Существующий результат отличается; файл сохранён без перезаписи');
  }
  return pathToFileURL(dest).href;
}

/**
 * Read a previously generated picture back from disk (the usual case when a user
 * asks to edit the last result). Returns null when the file is simply gone, so the
 * caller can fetch it from the service instead.
 */
export async function readStoredImage(cwd, jobId, name) {
  if (!JOB_ID.test(jobId) || !IMAGE_NAME.test(name)) throw Error('Некорректный сохранённый исходник');
  let current = await fs.realpath(cwd);
  for (const part of [...STORE, jobId, name]) {
    current = path.join(current, part);
    const stat = await fs.lstat(current);
    if (stat.isSymbolicLink()) throw Error('Сохранённый исходник не должен быть ссылкой');
    if (part === name && (!stat.isFile() || stat.size > MAX_IMAGE_BYTES)) throw Error('Сохранённый исходник повреждён');
  }
  return fs.readFile(current);
}

export { sha256, STORE };
