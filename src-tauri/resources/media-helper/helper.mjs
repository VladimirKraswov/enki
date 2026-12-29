#!/usr/bin/env node
// Local media helper for Enki.
//
// The owner's rule: files that are not text or images are never uploaded to a
// server. They are unpacked on this laptop with ffmpeg, and only the extracted
// text and a few frames leave the machine (frames only when a model can see).
//
// Endpoints (loopback only, no dependencies beyond Node and ffmpeg):
//   GET  /health   -> {ok, version, services, maxInputBytes, ffmpeg:{found,path,version}}
//   POST /v1/convert?kind=audio|video|pdf  (raw body) -> Conversion
//
// Conversion: {kind, text, images:[{label,mime,data}], audio:[{label,mime,data}], notes:[]}
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

export const VERSION = "1.0.0";
export const MAX_INPUT_BYTES = 512 * 1024 * 1024;

export const DEFAULTS = {
  port: 18107,
  ffmpeg: "ffmpeg",
  ffprobe: "ffprobe",
  frameMode: "auto", // auto: take frames for a video; off: audio only
  frameIntervalSec: 20, // one frame per this many seconds, spread over the file
  maxFrames: 8,
  frameMaxSide: 1024,
  chunkSeconds: 120, // ASR chunks: shorter files upload faster and fail less
  timeoutSec: 300,
};

export function parseArgs(argv) {
  const options = { ...DEFAULTS };
  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index];
    if (!raw.startsWith("--")) continue;
    const [flag, inline] = raw.slice(2).split("=");
    const value = inline ?? argv[index + 1];
    if (["port", "frameIntervalSec", "maxFrames", "frameMaxSide", "chunkSeconds", "timeoutSec"].includes(flag)) {
      const parsed = Number(value);
      if (Number.isFinite(parsed) && parsed > 0) options[flag] = Math.round(parsed);
      if (inline === undefined) index += 1;
    } else if (["ffmpeg", "ffprobe", "frameMode"].includes(flag)) {
      if (typeof value === "string" && value) options[flag] = value;
      if (inline === undefined) index += 1;
    }
  }
  return options;
}

function run(binary, args, { timeout = 120_000 } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(binary, args, { stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      resolve({ code: -1, stdout: Buffer.alloc(0), stderr: String(error) });
      return;
    }
    const out = [];
    const err = [];
    const timer = setTimeout(() => child.kill("SIGKILL"), timeout);
    child.stdout.on("data", (chunk) => out.push(chunk));
    child.stderr.on("data", (chunk) => err.push(chunk));
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ code: -1, stdout: Buffer.alloc(0), stderr: String(error) });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString("utf8") });
    });
  });
}

export async function ffmpegVersion(ffmpeg) {
  const result = await run(ffmpeg, ["-hide_banner", "-version"], { timeout: 15_000 });
  if (result.code !== 0) return null;
  const first = result.stdout.toString("utf8").split("\n")[0] || "";
  return first.replace(/^ffmpeg version\s*/i, "").trim() || "unknown";
}

/** Probe duration and basic stream facts. A file we cannot probe is not converted. */
export async function probe(ffprobe, file, runner = run) {
  const result = await runner(ffprobe, [
    "-v", "error", "-print_format", "json", "-show_format", "-show_streams", file,
  ], { timeout: 60_000 });
  if (result.code !== 0) throw new Error("ffprobe не смог прочитать файл: " + result.stderr.slice(0, 200));
  const info = JSON.parse(result.stdout.toString("utf8") || "{}");
  const streams = Array.isArray(info.streams) ? info.streams : [];
  const video = streams.find((stream) => stream.codec_type === 'video' && !stream.disposition?.attached_pic);
  const audio = streams.find((stream) => stream.codec_type === "audio");
  const duration = Number(info.format?.duration ?? video?.duration ?? audio?.duration ?? 0);
  if (!Number.isFinite(duration) || duration <= 0) throw new Error("Не удалось определить длительность файла.");
  return {
    duration,
    video: video ? { width: Number(video.width) || 0, height: Number(video.height) || 0 } : null,
    audio: !!audio,
    format: String(info.format?.format_name ?? ""),
  };
}

function clock(seconds) {
  const total = Math.max(0, Math.round(seconds));
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  return `${String(minutes).padStart(2, "0")}:${String(rest).padStart(2, "0")}`;
}

/** Evenly spread frame times: the first frame is not at 0 (often black). */
export function frameTimes(duration, { frameIntervalSec, maxFrames }) {
  if (!(duration > 0) || maxFrames <= 0) return [];
  const byInterval = Math.ceil(duration / Math.max(1, frameIntervalSec));
  const count = Math.max(1, Math.min(maxFrames, byInterval));
  const times = [];
  for (let index = 0; index < count; index += 1) {
    times.push(Math.min(duration - 0.05, (duration * (index + 0.5)) / count));
  }
  return times;
}

export async function readAudioChunks(runner, file, duration, chunkSeconds) {
  const chunks = [];
  const size = Math.max(10, chunkSeconds);
  if (!Number.isFinite(duration) || duration > 7200) throw new Error('Разделите запись на части до двух часов.');
  for (let start = 0; start < duration;) {
    const remaining = duration - start;
    const length = remaining < size + 1 ? remaining : size;
    const result = await runner("ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-ss", String(start), "-t", String(length), "-i", file,
      "-vn", "-ac", "1", "-ar", "16000", "-c:a", "aac", "-b:a", "64k",
      "-movflags", "frag_keyframe+empty_moov", "-f", "mp4", "pipe:1",
    ], { timeout: 180_000 });
    if (result.code !== 0 || result.stdout.length === 0) {
      throw new Error(`Не удалось извлечь звук с ${clock(start)}: ` + result.stderr.slice(0, 200));
    }
    chunks.push({
      label: `${clock(start)}–${clock(start + length)}`,
      mime: "audio/mp4",
      data: result.stdout.toString("base64"),
    });
    start += length;
  }
  return chunks;
}

export async function readFrames(runner, file, duration, options) {
  const frames = [];
  for (const at of frameTimes(duration, options)) {
    const result = await runner("ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-ss", String(at), "-i", file, "-frames:v", "1",
      "-vf", `scale='min(${options.frameMaxSide},iw)':-2`,
      "-q:v", "4", "-f", "image2pipe", "-c:v", "mjpeg", "pipe:1",
    ], { timeout: 120_000 });
    if (result.code !== 0 || result.stdout.length === 0) continue;
    frames.push({ label: clock(at), mime: "image/jpeg", data: result.stdout.toString("base64") });
  }
  return frames;
}

/** Convert one attachment. Pure enough to unit-test with an injected runner. */
export async function convert({ kind, bytes, options, runner = run, ffmpeg, ffprobe }) {
  const dir = await mkdtemp(path.join(tmpdir(), "enki-media-"));
  const file = path.join(dir, kind === "pdf" ? "input.pdf" : "input.bin");
  const encode = (_command, args, config) => runner(ffmpeg || 'ffmpeg', args, config);
  const notes = [];
  try {
    await writeFile(file, bytes);
    if (kind === "pdf") {
      const text = await run("pdftotext", [file, "-"], { timeout: 120_000 });
      if (text.code === 0) {
        const value = text.stdout.toString('utf8');
        if (value.length > 750_000) throw new Error('Разделите PDF на части до 750 000 символов.');
        return { kind, text: value, images: [], audio: [], notes };
      }
      notes.push("pdftotext недоступен или не смог прочитать файл — текст не извлечён.");
      return { kind, text: "", images: [], audio: [], notes };
    }
    const info = await probe(ffprobe, file, runner);
    notes.push(`Длительность: ${clock(info.duration)}${info.video ? `, ${info.video.width}×${info.video.height}` : ""}${info.audio ? "" : ", звуковой дорожки нет"}`);
    const audio = info.audio ? await readAudioChunks(encode, file, info.duration, options.chunkSeconds) : [];
    if (kind === "audio" && !audio.length) throw new Error("В файле не найдено аудио.");
    const frames = kind === "video" && info.video && options.frameMode !== "off"
      ? await readFrames(encode, file, info.duration, options)
      : [];
    if (kind === "video" && options.frameMode === "off") notes.push("Кадры не извлекались: режим «только звук».");
    if (kind === 'video' && info.video && options.frameMode !== 'off') {
      notes.push(`Кадров получено: ${frames.length} из ${frameTimes(info.duration, options).length} запрошенных. Это выборка, не вся запись.`);
    }
    return { kind, text: "", images: frames, audio, notes };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function json(response, status, body) {
  const payload = Buffer.from(JSON.stringify(body));
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": payload.length, "Cache-Control": "no-store" });
  response.end(payload);
}

export function createHelper(options, deps = {}) {
  const runner = deps.runner ?? run;
  const ffmpeg = options.ffmpeg;
  const ffprobe = options.ffprobe;
  return createServer(async (request, response) => {
    const origin = request.headers.origin;
    if (origin !== undefined) {
      if (!["tauri://localhost", "http://tauri.localhost", "https://tauri.localhost"].includes(origin))
        return json(response, 403, {error:"Недопустимый источник запроса"});
      response.setHeader('Access-Control-Allow-Origin', origin);
      response.setHeader('Vary', 'Origin');
      if (request.method === 'OPTIONS') {
        response.writeHead(204, {'Access-Control-Allow-Methods':'GET, POST','Access-Control-Allow-Headers':'Content-Type, X-Kind'});
        return response.end();
      }
    }
    let url;
    try { url = new URL(request.url ?? '/', 'http://127.0.0.1'); }
    catch { return json(response,400,{error:'Некорректный адрес'}); }
    if (request.method === "GET" && (url.pathname === "/health" || url.pathname === "/")) {
      const version = deps.version ?? (await ffmpegVersion(ffmpeg));
      return json(response, 200, {
        ok: true,
        version: VERSION, webview: true,
        services: ["pdf", "audio", "video"],
        maxInputBytes: MAX_INPUT_BYTES,
        ffmpeg: { found: !!version, path: ffmpeg, version: version ?? null },
        options: { frameMode: options.frameMode, frameIntervalSec: options.frameIntervalSec, maxFrames: options.maxFrames, chunkSeconds: options.chunkSeconds },
      });
    }
    if (request.method === "POST" && url.pathname === "/v1/convert") {
      const kind = url.searchParams.get('kind') ?? request.headers['x-kind'];
      if (request.headers['x-kind'] && request.headers['x-kind'] !== kind) return json(response,400,{error:'Типы файла не совпадают'});
      if (!["pdf", "audio", "video"].includes(kind)) return json(response, 400, { error: "kind: pdf, audio или video" });
      const declared = Number(request.headers["content-length"] ?? 0);
      if (declared > MAX_INPUT_BYTES) return json(response, 413, { error: "Файл больше 512 МБ" });
      const parts = [];
      let size = 0;
      try {
        for await (const chunk of request) {
          size += chunk.length;
          if (size > MAX_INPUT_BYTES) {
            response.destroy();
            return;
          }
          parts.push(chunk);
        }
        if (!size) return json(response, 400, { error: "Пустое тело запроса" });
        const result = await convert({ kind, bytes: Buffer.concat(parts), options, runner, ffmpeg, ffprobe });
        return json(response, 200, result);
      } catch (error) {
        return json(response, 422, { error: error instanceof Error ? error.message : String(error) });
      }
    }
    return json(response, 404, { error: "Маршрут не найден" });
  });
}

const isMain = process.argv[1] && import.meta.url === new URL(`file://${path.resolve(process.argv[1])}`).href;
if (isMain) {
  const options = parseArgs(process.argv.slice(2));
  const server = createHelper(options);
  server.listen(options.port, "127.0.0.1", () => {
    process.stdout.write(`enki-media-helper ${VERSION} on http://127.0.0.1:${options.port}\n`);
  });
  const stop = () => server.close(() => process.exit(0));
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
