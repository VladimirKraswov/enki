// Progress for image generation: an animated skeleton while a job runs and a
// real step/percent line when the service reports it. A clock is not progress,
// so only actual step/percent/stage numbers are shown as numbers.
import type { ToolState } from "../api/types";
import { codeImageTool } from "../images/jobs";

const IMAGE_TOOLS = new Set(["generate_image", "edit_image", "generate_icon_pack", "image_status"]);

interface Progress { phase?: string; step?: number; steps?: number; percent?: number; eta_seconds?: number }

// The service measures the interval between real step events, so an ETA is shown
// only when it reports one; it is never derived from a timer in the UI.
function etaLabel(progress: Progress): string {
  const eta = progress.eta_seconds;
  if (typeof eta !== "number" || !Number.isFinite(eta) || eta <= 0) return "";
  return eta >= 90 ? ` · ~${Math.round(eta / 60)} мин` : ` · ~${Math.round(eta)} с`;
}

function parseProgress(state: ToolState): Progress | null {
  const raw = state.output;
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const value = JSON.parse(raw);
    if (value && typeof value === "object") {
      const progress = (value as { progress?: Progress }).progress;
      if (progress && typeof progress === "object") return progress;
      const step = (value as { step?: number }).step;
      const steps = (value as { steps?: number }).steps;
      const percent = (value as { percent?: number }).percent;
      const phase = (value as { phase?: string }).phase ?? (value as { state?: string }).state;
      if (typeof step === "number" || typeof percent === "number") return { phase, step, steps, percent };
    }
  } catch { /* A non-JSON output is not progress evidence. */ }
  return null;
}

export function imageTool(tool?: string): boolean {
  return !!tool && IMAGE_TOOLS.has(tool.replace(/^mesh_enki_images_/, ""));
}

export function ImageProgress({ state, tool }: { state: ToolState; tool?: string }) {
  if (codeImageTool(tool)) {
    const code = typeof state.input === "object" && state.input ? (state.input as { code?: unknown }).code : null;
    const drawing = typeof code === "string" && /\$\.image\.(draw|generate|edit)/.test(code);
    if (!drawing) return null;
    if (state.status === "running") return <Skeleton label="Генерация изображения…" />;
    return null;
  }
  if (!imageTool(tool)) return null;
  const progress = parseProgress(state);
  if (progress) {
    const { phase, step, steps, percent } = progress;
    const hasSteps = typeof step === "number" && typeof steps === "number" && steps > 0;
    const label = `${phase && phase !== "completed" && phase !== "failed" ? `${phase} · ` : ""}${hasSteps ? `шаг ${step} из ${steps}` : ""}${typeof percent === "number" ? ` · ${Math.round(percent)}%` : ""}${etaLabel(progress)}`.trim();
    if (label) return <ProgressBar label={label} percent={typeof percent === "number" ? percent : hasSteps ? (step! / steps!) * 100 : undefined} />;
  }
  if (state.status === "running") return <Skeleton label="Генерация изображения…" />;
  return null;
}

function Skeleton({ label }: { label: string }) {
  return <div className="image-progress" role="status" aria-label={label}>
    <span className="image-progress-skeleton" aria-hidden="true" />
    <span className="image-progress-label">{label}</span>
  </div>;
}

function ProgressBar({ label, percent }: { label: string; percent?: number }) {
  return <div className="image-progress" role="status" aria-label={label}>
    <span className="image-progress-track" aria-hidden="true">
      {typeof percent === "number" && <span className="image-progress-fill" style={{ width: `${Math.max(0, Math.min(100, percent))}%` }} />}
    </span>
    <span className="image-progress-label">{label}</span>
  </div>;
}
