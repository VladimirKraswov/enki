import type { ModelInfo, PromptPartInput, TextPartInput } from "../api/types";
import type { AsrSettings } from "../voice/asr";
import type { Conversion, HelperAsset } from './helper';
import { enabled, fileModules, type FileOptions } from './modules';
import type { DraftAttachment } from "./drafts";
import type { ArchiveStager } from './archive';

export type PreparedPart = PromptPartInput | TextPartInput;
const textExtensions = /\.(txt|md|markdown|json|jsonc|csv|tsv|log|yml|yaml|xml|html|css|js|jsx|ts|tsx|py|rs|go|sh|sql|svg|srt|vtt|jsonl|ndjson|toml|ini|conf|tex|rst|java|kt|c|cpp|h|hpp|swift|php|rb|cs|vue|svelte|diff|patch)$/i;
const imageExtensions = /\.(png|jpe?g|gif|webp|bmp|heic|heif|tiff?)$/i;
const pdfExtensions = /\.pdf$/i;
const audioExtensions = /\.(mp3|m4a|aac|wav|ogg|opus|flac|webm)$/i;
const videoExtensions = /\.(mp4|mov|m4v|mkv|avi|webm)$/i;

export function fileKind(file: Pick<DraftAttachment, "name" | "mime">): "text" | "image" | "pdf" | "audio" | "video" | "archive" | "office" | "unsupported" {
  const mime = file.mime.toLowerCase().split(";")[0];
  if (/\.(docx|xlsx|pptx)$/i.test(file.name)) return 'office';
  if (/\.zip$/i.test(file.name)) return 'archive';
  if (mime === "application/pdf" || pdfExtensions.test(file.name)) return "pdf";
  if (mime.startsWith("image/") || imageExtensions.test(file.name)) return "image";
  if (mime.startsWith('audio/')) return 'audio';
  if (mime.startsWith("video/") || videoExtensions.test(file.name)) return "video";
  if (mime.startsWith("audio/") || audioExtensions.test(file.name)) return "audio";
  if (mime.startsWith("text/") || ["application/json", "application/xml", "application/javascript"].includes(mime) || textExtensions.test(file.name)) return "text";
  return "unsupported";
}

function base64(bytes: Uint8Array): string {
  // The model wire format requires base64; current WebViews encode directly from bytes.
  const native = (bytes as Uint8Array & {toBase64?: () => string}).toBase64;
  if (native) return native.call(bytes);
  let value = "";
  for (let i = 0; i < bytes.length; i += 8192) value += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(value);
}
async function uri(blob: Blob, mime: string): Promise<string> {
  return `data:${mime};base64,${base64(new Uint8Array(await blob.arrayBuffer()))}`;
}
function assetPart(asset: HelperAsset, filename: string): PromptPartInput {
  return { type: "file", filename, mime: asset.mime, url: `data:${asset.mime};base64,${asset.data}` };
}
function textPart(name: string, value: string): PromptPartInput {
  const data = new TextEncoder().encode(value);
  return { type: "file", filename: name, mime: "text/plain", url: `data:text/plain;base64,${base64(data)}` };
}
async function normalizedImage(blob: Blob): Promise<string> {
  const image = await createImageBitmap(blob);
  try {
    const canvas = document.createElement("canvas");
    canvas.width = image.width; canvas.height = image.height;
    if (!canvas.width || !canvas.height || canvas.width * canvas.height > 40_000_000)
      throw new Error("Изображение слишком большое для преобразования.");
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Нет поддержки Canvas.");
    context.drawImage(image, 0, 0);
    return await new Promise<string>((resolve, reject) => canvas.toBlob(output => {
      if (!output) { reject(new Error("Не удалось преобразовать изображение.")); return; }
      void uri(output, "image/png").then(resolve, reject);
    }, "image/png"));
  } finally { image.close(); }
}

/** What a converted document must contain before it is sent. A PDF must never
 * turn into a handful of images that the model then calls "no file attached". */
export function validateConverted(name: string, converted: Conversion, model: ModelInfo, blindNote?: string): void {
  if (!converted.text.trim() && !converted.images.length)
    throw new Error(`Из «${name}» не удалось извлечь ни текста, ни страниц. Файл не отправлен.`);
  if (!converted.text.trim() && converted.images.length > 0 && !model.capabilities?.input?.image)
    throw new Error(`«${name}» — скан без текстового слоя, а модель ${model.name ?? model.id} не принимает изображения. Нужен PDF с текстовым слоем или модель с поддержкой изображений.${blindNote ? ` ${blindNote}` : ""}`);
}

/** Summary text the model always receives, so a converted PDF still reads as a
 * document: its name, what was extracted and whether a text layer existed. */
export function conversionSummary(name: string, kind: Conversion["kind"], converted: Conversion): string {
  const labels = converted.images.map((image, index) => `Изображение ${index + 1}: ${image.label}`);
  return [
    `Имя файла: ${name}`, `Тип: ${kind}`,
    kind !== 'pdf' ? (converted.audio.length ? 'Расшифровка речи по интервалам исходной записи. Границы относятся к фрагментам, не к отдельным словам.' : 'Расшифровки речи нет.') :
      converted.text.trim() ? "Извлечён текст документа ниже." : "Текстового слоя нет — приложены изображения страниц.",
    ...converted.notes, ...labels,
  ].join("\n");
}

export async function prepareAttachments(
  files: DraftAttachment[], model: ModelInfo, helperEndpoint: string, asr: AsrSettings, signal: AbortSignal,
  onProgress: (label: string) => void = () => {},
  stage?: ArchiveStager,
  options: { imageReferences?: boolean; blindNote?: string; modules?:FileOptions } = {},
): Promise<PreparedPart[]> {
  const input = model.capabilities?.input;
  const parts: PreparedPart[] = [];
  for (const file of files) {
    if (signal.aborted) throw signal.reason;
    const kind = fileKind(file);
    onProgress(`Подготовка: ${file.name}`);
    if (kind === "unsupported") throw new Error(`Формат файла «${file.name}» не поддерживается. Выберите ZIP, DOCX, XLSX, PPTX, изображение, PDF, аудио, видео или текстовый файл.`);
    if (kind === "text") {
      // The runtime decodes text/plain file parts into the prompt. Guard model context rather than silently truncate.
      const bytes = new Uint8Array(await file.blob.arrayBuffer());
      const encoding = bytes[0]===255 && bytes[1]===254 ? 'utf-16le' : bytes[0]===254 && bytes[1]===255 ? 'utf-16be' : 'utf-8';
      let value: string;
      try { value = new TextDecoder(encoding,{fatal:true}).decode(bytes); }
      catch { throw Error(`Не удалось прочитать «${file.name}». Сохраните текст в UTF-8.`); }
      if (value.includes('\0')) throw Error(`«${file.name}» содержит двоичные данные. Проверьте формат файла.`);
      if (value.length > 750_000) throw new Error(`Текст «${file.name}» слишком длинный для одной отправки (до 750 000 символов). Разделите файл.`);
      parts.push(textPart(file.name, value));
      continue;
    }
    if (kind === "image") {
      if (!input?.image && !options.imageReferences) throw new Error(`Модель ${model.name ?? model.id} не принимает изображения.${options.blindNote ? ` ${options.blindNote}` : ""}`);
      const direct = ["image/png", "image/jpeg", "image/gif", "image/webp"].includes(file.mime);
      const mime = direct ? file.mime : "image/png";
      let url: string;
      try { url = direct ? await uri(file.blob, mime) : await normalizedImage(file.blob); }
      catch { throw new Error(`Изображение «${file.name}» не удалось преобразовать в PNG.`); }
      parts.push({ type: "file", filename: direct ? file.name : `${file.name}.png`, mime, url });
      continue;
    }
    const handler = fileModules[kind];
    onProgress(`Локально · ${handler.title}: ${file.name}`);
    const converted = await handler.prepare({file,signal,progress:onProgress,endpoint:helperEndpoint,
      asr,vision:!!input?.image,stage},enabled(options.modules,kind));
    signal.throwIfAborted();
    if (typeof converted === 'string') { parts.push(textPart(`${file.name}.txt`,converted)); continue; }
    if ('type' in converted) { parts.push(converted); continue; }
    if (converted.kind==='pdf') validateConverted(file.name, converted, model, options.blindNote);
    const summary = conversionSummary(file.name, converted.kind, converted);
    const description = [summary,converted.text].filter(Boolean).join('\n\n');
    if (description.length>750_000) throw Error(`Слишком много текста в «${file.name}». Разделите файл.`);
    parts.push(textPart(`${file.name}.описание.txt`, description));
    converted.images.forEach((image, index) => parts.push(assetPart(image, `${file.name}.${kind === "pdf" ? "page" : "frame"}-${index + 1}.jpg`)));
  }
  signal.throwIfAborted();
  onProgress("");
  return parts;
}

export function pastedTextFile(text: string): File {
  return new File([text], `вставленный-текст-${new Date().toISOString().replace(/[:.]/g, "-")}.txt`, { type: "text/plain" });
}
export const LARGE_PASTE_THRESHOLD = 8000;
