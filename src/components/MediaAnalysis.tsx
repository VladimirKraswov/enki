import { Channel } from "@tauri-apps/api/core";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { useEffect, useRef, useState } from "react";
import { attachmentDrafts } from "../attachments/drafts";
import { capabilityNative } from "../capabilities/integration";
import { mediaName, supportedMedia } from "../attachments/mediaAnalysis";

type Mode = "auto" | "audio" | "screen";
interface Options { mode: Mode; maxFrames: number; language: string }
interface EngineStatus { whisper: boolean; modelName: string | null; diarization: boolean; speakerModels: boolean }
type Selection = "recording" | "speech-model" | "speaker-models";
interface Frame { atMs: number; data: string; text?: string }
interface Speech { startMs: number; endMs: number; text: string; speaker?: number | null }
interface Analysis { name: string; durationMs: number; video: boolean; audio: boolean; speechProcessed: boolean; frames: Frame[]; speech: Speech[]; notes: string[] }
const defaults: Options = { mode: "auto", maxFrames: 8, language: "ru" };
function savedOptions(): Options {
  try {
    const value = JSON.parse(localStorage.getItem("enki-media-options-v1") ?? "null");
    if (value && ["auto", "audio", "screen"].includes(value.mode) && ["ru", "en", "auto"].includes(value.language) && Number.isInteger(value.maxFrames) && value.maxFrames >= 1 && value.maxFrames <= 24) return value;
  } catch { /* optional client preference */ }
  return defaults;
}
export function mediaTime(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60].map(value => String(value).padStart(2, "0")).join(":");
}
function transcript(result: Analysis, includeImages: boolean): string {
  const events = [...result.speech.map(line => ({at: line.startMs, text: `[${mediaTime(line.startMs)}–${mediaTime(line.endMs)}] ${line.speaker ? `Спикер ${line.speaker}: ` : ""}${line.text}`})),
    ...result.frames.map((frame, index) => ({at: frame.atMs, text: `[${mediaTime(frame.atMs)}] Кадр ${index + 1}${includeImages ? ` (кадр-${String(index + 1).padStart(2, '0')}.jpg)` : ""}${frame.text ? `\nТекст с экрана: ${frame.text}` : ""}`}))];
  events.sort((left, right) => left.at - right.at);
  return [`Запись: ${result.name}`, `Длительность: ${mediaTime(result.durationMs)}`, "Номер спикера относится только к этой записи; пустая метка означает, что голос не определён. Кадры отмечены по позиции в записи.",
    ...result.notes, "", ...events.map(event => event.text)].join("\n");
}

export default function MediaAnalysis({ initialPath, scope, canAttach, close }: {
  initialPath: string; scope: string; canAttach: (scope: string) => boolean; close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null), active = useRef<string | null>(null), closeRef = useRef(close);
  closeRef.current = close;
  const [path, setPath] = useState(initialPath), [options, setOptions] = useState(savedOptions);
  const [status, setStatus] = useState<EngineStatus | null>(null), [result, setResult] = useState<Analysis | null>(null);
  const [stage, setStage] = useState(""), [error, setError] = useState(""), [notice, setNotice] = useState(""), [busy, setBusy] = useState(false);
  const [picking, setPicking] = useState(false), [attaching, setAttaching] = useState(false), [includeImages, setIncludeImages] = useState(false);
  const [clip, setClip] = useState<{url: string; at: number} | null>(null), [listening, setListening] = useState(false);
  const listenGeneration = useRef(0);
  useEffect(() => () => { if (clip) URL.revokeObjectURL(clip.url); }, [clip]);
  const locked = useRef(false);
  locked.current = busy || picking || attaching || listening;
  useEffect(() => {
    const element = dialog.current!, previous = document.activeElement as HTMLElement | null;
    element.showModal();
    let disposed = false, unlisten: (() => void) | undefined;
    void getCurrentWebview().onDragDropEvent(event => {
      if (disposed || locked.current || event.payload.type !== "drop") return;
      const files = event.payload.paths;
      if (files.length !== 1 || !supportedMedia(files[0])) { setError("Перетащите один локальный аудио- или видеофайл."); return; }
      setPath(files[0]); setResult(null); setClip(null); setError(""); setNotice("");
    }).then(stop => { if (disposed) stop(); else unlisten = stop; }).catch(() => {});
    void capabilityNative<EngineStatus>("media_analysis_status").then(value => { if (!disposed) setStatus(value); }).catch(problem => { if (!disposed) setError(String(problem)); });
    return () => {
      disposed = true; listenGeneration.current++; unlisten?.(); element.close();
      if (active.current) void capabilityNative("media_analysis_cancel", {id: active.current}).catch(() => {});
      if (previous?.isConnected) previous.focus();
    };
  }, []);
  const change = (value: Options) => {
    setOptions(value);
    try { localStorage.setItem("enki-media-options-v1", JSON.stringify(value)); } catch { /* optional */ }
  };
  const choose = async (kind: Selection) => {
    setError(""); setPicking(true);
    try {
      const selected = await capabilityNative<string | null>("media_analysis_choose", { kind });
      if (selected && kind === "recording") { setPath(selected); setResult(null); setClip(null); setNotice(""); }
      if (selected && kind !== "recording") setStatus(await capabilityNative<EngineStatus>("media_analysis_status"));
    } catch (problem) { setError(String(problem)); }
    finally { setPicking(false); }
  };
  const start = async () => {
    if (active.current || !path) return;
    const id = crypto.randomUUID(); active.current = id;
    setResult(null); setClip(null); setError(""); setNotice(""); setBusy(true); setStage("Подготовка…");
    const progress = new Channel<string>();
    progress.onmessage = value => { if (active.current === id) setStage(value); };
    try { setResult(await capabilityNative<Analysis>("media_analysis_run", {id, path, options, progress})); }
    catch (problem) { setError(String(problem)); }
    finally { active.current = null; setBusy(false); setStage(""); }
  };
  const cancel = async () => {
    const id = active.current;
    if (!id) return;
    setStage("Отменяю обработку…");
    try { await capabilityNative("media_analysis_cancel", {id}); } catch (problem) { setError(String(problem)); }
  };
  const listen = async (at: number) => {
    if (listening || !path) return;
    const generation = ++listenGeneration.current;
    setClip(null); setListening(true); setError("");
    try {
      const data = await capabilityNative<string>("media_analysis_listen", {path, atMs: at});
      if (listenGeneration.current !== generation) return;
      const wav = new Blob([Uint8Array.from(atob(data), character => character.charCodeAt(0))], {type: "audio/wav"});
      setClip({at, url: URL.createObjectURL(wav)});
    } catch (problem) { if (listenGeneration.current === generation) setError(String(problem)); }
    finally { if (listenGeneration.current === generation) setListening(false); }
  };
  const attach = async () => {
    if (!result || !canAttach(scope)) { setError("Откройте исходный чат и дождитесь окончания текущей отправки."); return; }
    setAttaching(true); setError("");
    try {
      const files = [new File([transcript(result, includeImages)], `${result.name}.разбор.txt`, {type: "text/plain"})];
      if (includeImages) for (const [index, frame] of result.frames.entries()) {
        const data = frame.data.split(",", 2)[1];
        files.push(new File([Uint8Array.from(atob(data), c => c.charCodeAt(0))], `кадр-${String(index + 1).padStart(2, "0")}.jpg`, {type: "image/jpeg"}));
      }
      await attachmentDrafts.add(scope, files);
      setNotice("Разбор добавлен в черновик. Ничего не отправлено.");
    } catch (problem) { setError(String(problem)); }
    finally { setAttaching(false); }
  };
  const timeline = result ? [...result.speech.map((line, index) => ({at: line.startMs, id: `s${index}`, line, frame: undefined})),
    ...result.frames.map((frame, index) => ({at: frame.atMs, id: `f${index}`, frame, line: undefined}))].sort((a, b) => a.at - b.at) : [];
  return <dialog ref={dialog} className="media-analysis-dialog" aria-labelledby="media-analysis-title" data-media-analysis
    onCancel={event => { event.preventDefault(); if (!locked.current) closeRef.current(); }}>
    <div className="context-panel-header"><h2 id="media-analysis-title">Разбор аудио и видео</h2>
      <button className="btn" disabled={locked.current} onClick={close}>Закрыть</button></div>
    <p>Выберите или перетащите сюда запись. Звук, видео и результаты остаются на этом компьютере до явной отправки из чата.</p>
    <div className="media-analysis-controls"><button className="btn" disabled={locked.current} onClick={() => void choose("recording")}>Выбрать запись</button>
      <span>{path ? mediaName(path) : "Файл не выбран"}</span></div>
    <details><summary>Настройки разбора</summary>
      <div className="media-analysis-controls">
        <label>Язык речи <select disabled={locked.current} value={options.language} onChange={e => change({...options, language: e.target.value})}>
          <option value="ru">Русский</option><option value="en">Английский</option><option value="auto">Авто</option></select></label>
        <label>Лимит кадров <select disabled={locked.current} value={options.maxFrames} onChange={e => change({...options, maxFrames: Number(e.target.value)})}>
          {[4, 8, 12, 16, 24].map(n => <option key={n}>{n}</option>)}</select></label>
        <button className="btn" disabled={locked.current} onClick={() => void choose("speech-model")}>Выбрать модель Whisper</button>
        <button className="btn" disabled={locked.current} onClick={() => void choose("speaker-models")}>Выбрать модели спикеров</button>
      </div>
      {status && <p>{status.whisper ? "whisper-cli найден" : "Нужен whisper-cli из whisper.cpp"} · {status.modelName ?? "Локальная GGML-модель не выбрана"}. {status.diarization ? "sherpa-onnx найден" : "Для разделения голосов нужен sherpa-onnx"} · {status.speakerModels ? "Модели спикеров выбраны" : "Папка с segmentation.onnx и embedding.onnx не выбрана"}. FFmpeg настраивается в «Файлы и медиа».</p>}
    </details>
    <div className="media-analysis-controls"><label>Режим <select disabled={locked.current} value={options.mode} onChange={e => change({...options, mode: e.target.value as Mode})}>
      <option value="auto">Авто: заметные изменения</option><option value="audio">Только звук</option><option value="screen">Звук и экран: больше изменений</option></select></label>
      {busy ? <button className="btn" onClick={() => void cancel()}>Отменить</button> : <button className="btn primary" disabled={!path || locked.current} onClick={() => void start()}>Разобрать локально</button>}
    </div>
    {stage && <p role="status">{stage}</p>}{error && <p role="alert" className="settings-inline-error">{error}</p>}
    {result && <section aria-label="Временная шкала">
      <h3>{mediaTime(result.durationMs)} · {result.speech.length} фрагментов речи · {result.frames.length} кадров</h3>
      {!result.audio && <p>Звуковой дорожки нет.</p>}{!result.video && <p>Видеодорожки нет.</p>}
      {result.speechProcessed && !result.speech.length && <p>Речь не распознана.</p>}
      {result.notes.map((note, index) => <p key={index}>{note}</p>)}
      {listening && <p role="status">Готовлю фрагмент звука…</p>}
      {result.audio && !result.speech.length && <>
        <button className="btn small ghost" disabled={listening} onClick={() => void listen(0)}>Прослушать начало записи</button>
        {clip && <audio controls autoPlay src={clip.url} aria-label="Звук с начала записи"/>}
      </>}
      {timeline.length > 0 && <ol className="media-analysis-timeline">{timeline.map(event => <li key={event.id}>
        <time>{mediaTime(event.at)}{event.line && `–${mediaTime(event.line.endMs)}`}</time>
        {result.audio && event.line && <button className="btn small ghost" disabled={listening} aria-label={`Прослушать с ${mediaTime(event.at)}`} onClick={() => void listen(event.at)}>Прослушать</button>}
        {clip?.at === event.at && event.line && <audio controls autoPlay src={clip.url} aria-label={`Звук с ${mediaTime(event.at)}`}/>}
        {event.line ? <p>{event.line.speaker && <strong>Спикер {event.line.speaker}: </strong>}{event.line.text}</p> : event.frame && <><img src={event.frame.data} loading="lazy" alt={`Кадр на ${mediaTime(event.at)}`}/>{event.frame.text && <details><summary>Текст с экрана</summary><p>{event.frame.text}</p></details>}</>}
      </li>)}</ol>}
      {timeline.length > 0 && <div className="media-analysis-controls">
        {result.frames.length > 0 && <label><input type="checkbox" checked={includeImages} disabled={attaching} onChange={e => setIncludeImages(e.target.checked)}/> Приложить кадры вместе с текстом</label>}
        <button className="btn" disabled={attaching || !!notice || !canAttach(scope)} onClick={() => void attach()}>Добавить разбор в черновик</button>
      </div>}
      {notice && <p role="status">{notice}</p>}
    </section>}
  </dialog>;
}
