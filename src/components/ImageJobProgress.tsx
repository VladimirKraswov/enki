import { useEffect, useRef, useState } from "react";
import { capabilityNative } from "../capabilities/integration";
import { jobActive, jobHasImages, jobPhaseLabel, type ImageJobRef } from "../images/jobs";
import { imageRatio } from "../images/preview";
import { failureText, imageDownloadFailure, imagePollFailure, interpretImageFailure } from "../ui/failure";
import type { ImageResult } from "../images/results";
import GeneratedImages from "./GeneratedImages";
import { useAppSelector } from "../state/store";

interface JobView {
  id: string; state: string; mode?: string; width?: number; height?: number;
  progress?: { phase?: string; step?: number; steps?: number; percent?: number; eta_seconds?: number; preview?: boolean };
  error?: { code?: string; message?: string };
}
const POLL_MS = 1500;
// Intermediate frames change once every couple of steps, so a second poll per frame
// would only move the same picture again.
const PREVIEW_POLL_MS = 1200;
function failureMessage(error: unknown) { return error instanceof Error ? error.message : String(error); }

export default function ImageJobProgress({ jobId, directory, hasImages, knownState, liveJob }: {
  jobId: string; directory?: string | null; hasImages: boolean; knownState?: string; liveJob?: ImageJobRef;
}) {
  const [job, setJob] = useState<JobView | null>(null), [pollError, setPollError] = useState("");
  const [result, setResult] = useState<ImageResult | null>(null), [resultError, setResultError] = useState("");
  const [fetching, setFetching] = useState(false), [cancelling, setCancelling] = useState(false);
  const [refresh, setRefresh] = useState(0), [retryResult, setRetryResult] = useState(0);
  const [preview, setPreview] = useState("");
  const [cancelError, setCancelError] = useState(false);
  const pollGeneration = useRef(0);
  const previewGeneration = useRef(0);
  const receivingProgress = liveJob?.live === true;
  const knownTerminal = !!knownState && !jobActive(knownState);
  const nativeTerminal = !!job && !jobActive(job.state);
  useEffect(() => {
    if (hasImages || receivingProgress || cancelling || nativeTerminal) return;
    const generation = ++pollGeneration.current;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const current = () => pollGeneration.current === generation;
    const read = async () => {
      try {
        const value = await capabilityNative<JobView>("image_job", { jobId });
        if (!current()) return;
        setPollError(""); setJob(value);
        if (jobActive(value.state) && !knownTerminal) timer = setTimeout(() => void read(), POLL_MS);
      } catch (error) { if (current()) setPollError(failureMessage(error)); }
    };
    void read();
    return () => { ++pollGeneration.current; clearTimeout(timer); };
  }, [jobId, hasImages, receivingProgress, knownTerminal, nativeTerminal, cancelling, refresh]);

  const currentJob = receivingProgress && (!job || jobActive(job.state)) ? liveJob : job;
  const state = knownTerminal && (!currentJob || jobActive(currentJob.state)) ? knownState! : currentJob?.state ?? knownState ?? "queued";
  // While sampling the engine sends coarse pictures of the canvas. The card asks for
  // them only after the service says one exists, so a device whose engine stays
  // silent spends no requests on previews at all.
  const wantsPreview = !hasImages && jobActive(state) && currentJob?.progress?.preview === true;
  useEffect(() => {
    const generation = ++previewGeneration.current;
    if (!wantsPreview) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const current = () => previewGeneration.current === generation;
    const read = async () => {
      try {
        const value = await capabilityNative<string>("image_job_preview", { jobId });
        if (current() && typeof value === "string" && value) setPreview(value);
      } catch { /* a frame that has not arrived yet is not a failure worth showing */ }
      if (current()) timer = setTimeout(() => void read(), PREVIEW_POLL_MS);
    };
    void read();
    return () => { ++previewGeneration.current; clearTimeout(timer); };
  }, [jobId, wantsPreview]);

  useEffect(() => {
    if (state !== "completed" || hasImages || receivingProgress || result || !directory) return;
    let current = true;
    const timer = setTimeout(() => {
      setFetching(true); setResultError("");
      void capabilityNative<Pick<ImageResult, "images">>("image_job_result", { jobId, directory })
        .then(value => {
          if (!value.images.length) throw Error("Сервис завершил задание без файлов.");
          if (current) setResult({ enkiImages: 1, status: "completed", images: value.images });
        }).catch(error => { if (current) setResultError(failureMessage(error)); })
        .finally(() => { if (current) setFetching(false); });
    }, 2500);
    return () => { current = false; clearTimeout(timer); };
  }, [state, hasImages, receivingProgress, result, directory, jobId, retryResult]);

  if (hasImages) return null;
  if (result) return <GeneratedImages result={result} />;

  const cancel = async () => {
    ++pollGeneration.current;
    setCancelling(true); setCancelError(false);
    try { setJob(await capabilityNative<JobView>("image_job_cancel", { jobId })); setPollError(""); }
    catch { setCancelError(true); }
    finally { setCancelling(false); }
  };
  const active = jobActive(state), running = active && !pollError;
  const reported = currentJob?.progress?.percent;
  const percent = state !== 'queued' && typeof reported === "number" && Number.isFinite(reported) ? Math.max(0, Math.min(100, reported)) : undefined;
  // Only the service's measured ETA is shown; the card never runs its own clock.
  const reportedEta = currentJob?.progress?.eta_seconds;
  const eta = typeof reportedEta === "number" && Number.isFinite(reportedEta) && reportedEta > 0 ? Math.round(reportedEta) : undefined;
  const failed = state === "failed";
  const label = cancelling ? "Запрашиваю отмену…" : pollError && active ? "Статус недоступен"
    : active ? !knownState && !currentJob ? "Проверяю статус…" : state === "queued" && !currentJob?.progress?.phase ? "В очереди" : jobPhaseLabel(currentJob?.progress)
    : failed ? "Генерация не удалась" : state === "cancelled" ? "Генерация отменена"
    : resultError ? "Изображение готово на сервере" : fetching ? "Загрузка готового PNG" : "Генерация завершена";
  const showCanvas = active || state === "completed";
  const animate = (running || (state === "completed" && !!directory && !resultError)) && !preview;
  const announcement = running && !cancelling && currentJob?.progress?.phase === "sampling" ? "Рисую изображение" : label;
  return <section className={`image-job-card${failed ? " failed" : ""}`} aria-label="Генерация изображения">
    {liveJob?.correctionReason && <p className="asset-reason"><strong>Что меняется · </strong>{liveJob.correctionReason}</p>}
    <header className="image-card-header">
      <span className="image-card-title">{liveJob?.correctionReason ? 'Версия 2' : currentJob?.mode === "edit" || currentJob?.mode === 'image-edit' ? "Правка изображения" : "Изображение"}</span>
      <span className="image-card-state"><span className={`image-job-dot ${running ? "active" : state}`} aria-hidden />{label}</span>
    </header>
    <span className="sr-only" role="status">{announcement}</span>
    {showCanvas && <div className="image-skeleton image-canvas" style={{ aspectRatio: imageRatio(currentJob?.width ?? liveJob?.width, currentJob?.height ?? liveJob?.height) }} aria-hidden={!preview}>
      {preview ? <><img className="image-preview" src={preview} alt="Промежуточный кадр генерации" />
        <span className="image-preview-note">черновик</span></> : animate && <span className="image-skeleton-shimmer" />}
    </div>}
    {running && <div className="image-job-meter">
      <div className="image-job-bar" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}
        aria-label="Прогресс генерации изображения"><span className={percent === undefined ? "indeterminate" : ""} style={percent === undefined ? undefined : { transform: `scaleX(${percent / 100})` }} /></div>
      {percent !== undefined && <span className="image-job-percent">{percent}%</span>}
      {eta !== undefined && <span className="image-job-eta">{eta >= 90 ? `≈ ${Math.round(eta / 60)} мин` : `≈ ${eta} с`}</span>}
    </div>}
    {failed && <p className="image-job-note">{failureText(interpretImageFailure(job?.error?.code, job?.error?.message))}</p>}
    {pollError && <p className="image-job-note" role="alert">{failureText(imagePollFailure(pollError))}</p>}
    {resultError && <p className="image-job-note" role="alert">{failureText(imageDownloadFailure(resultError))}</p>}
    {cancelError && active && <p className="image-job-note" role="alert">Отмена не подтверждена. Задание может продолжаться; следите за статусом.</p>}
    <div className="image-job-actions">
      {active && <button className="btn small" disabled={cancelling} onClick={() => void cancel()}>{cancelling ? "Отменяю…" : "Отменить"}</button>}
      {pollError && active && <button className="btn small" onClick={() => { setPollError(""); setRefresh(value => value + 1); }}>Проверить снова</button>}
      {resultError && <button className="btn small" onClick={() => { setResultError(""); setRetryResult(value => value + 1); }}>Повторить загрузку</button>}
      {state === "completed" && !directory && <span className="image-job-note">Файл пока не сохранён: папка чата недоступна.</span>}
    </div>
  </section>;
}

export function ImageJobs({ jobs, imageUrls }: { jobs: readonly ImageJobRef[]; imageUrls: readonly string[] }) {
  const { directory } = useAppSelector(s => ({ directory: s.directory }));
  const pending = jobs.filter(job => !jobHasImages(job.id, imageUrls));
  if (!pending.length) return null;
  return <div className="turn-image-jobs">{pending.map(job => <ImageJobProgress key={job.id} jobId={job.id}
    directory={directory} hasImages={false} knownState={job.state} liveJob={job} />)}</div>;
}
