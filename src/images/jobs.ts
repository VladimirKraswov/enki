import type {MessagePart} from '../api/types';

/** Tools of the image service whose output names a durable job. */
const JOB_TOOLS = new Set(['generate_image', 'edit_image', 'generate_icon_pack', 'image_status', 'cancel_image']);
const JOB_ID = /^[a-f0-9-]{36}$/;
const TERMINAL = new Set(['completed', 'failed', 'cancelled']);

export interface ImageJobProgressFields { phase?: string; step?: number; steps?: number; percent?: number; eta_seconds?: number; preview?: boolean }
export interface ImageJobRef {
  id: string; state: string; correctionReason?:string; mode?: string; width?: number; height?: number; progress?: ImageJobProgressFields; live?: boolean;
}

export const codeImageTool = (tool?: string) => tool === 'code_execute' || tool === 'mesh_codemode_code_execute';
const finite = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : undefined;

/** Latest known job state per id from the turn's image tool outputs. */
export function imageJobRefs(parts: readonly MessagePart[]): ImageJobRef[] {
  const byId = new Map<string, ImageJobRef>();
  for (const part of parts) {
    const codeMode = codeImageTool(part.tool);
    if (part.type !== 'tool' || !part.tool || (!codeMode && !JOB_TOOLS.has(part.tool.replace(/^mesh_enki_images_/, '')))) continue;
    const output = part.state?.output;
    if (typeof output !== 'string' || output.length > 32768 || !output.includes('"id"')) continue;
    let parsed: { id?: unknown; correction_reason?:unknown; state?: unknown; mode?: unknown; width?: unknown; height?: unknown; progress?: ImageJobProgressFields };
    try { parsed = JSON.parse(output); } catch { continue }
    if (!parsed || typeof parsed.id !== 'string' || !JOB_ID.test(parsed.id) || typeof parsed.state !== 'string') continue;
    const value: ImageJobRef = { id: parsed.id, state: parsed.state, ...(typeof parsed.mode === 'string' ? { mode: parsed.mode } : {}) };
    const reason = typeof parsed.correction_reason === 'string' ? parsed.correction_reason.trim().slice(0,240) : byId.get(parsed.id)?.correctionReason;
    if (reason) value.correctionReason = reason;
    if (codeMode) {
      value.live = part.state?.status === 'running';
      value.width = finite(parsed.width); value.height = finite(parsed.height);
      if (parsed.progress && typeof parsed.progress === 'object') {
        const { phase, step, steps, percent, eta_seconds, preview } = parsed.progress;
        value.progress = { phase: typeof phase === 'string' ? phase : undefined, step: finite(step), steps: finite(steps), percent: finite(percent), eta_seconds: finite(eta_seconds), ...(preview === true ? { preview: true } : {}) };
      }
    }
    byId.delete(parsed.id);
    byId.set(parsed.id, value);
  }
  return [...byId.values()];
}

/** A job whose images are already shown in the turn needs no extra card. */
export function jobHasImages(jobId: string, imageUrls: readonly string[]): boolean {
  return imageUrls.some(url => url.includes('/' + jobId + '/'));
}

export const jobActive = (state: string) => !TERMINAL.has(state);

/** Human phase of the hub job, honest about what the engine is doing. */
export function jobPhaseLabel(progress?: { phase?: string; step?: number; steps?: number } | null): string {
  const phase = progress?.phase;
  if (phase === 'queued') return 'В очереди';
  if (phase === 'prepare') return 'Готовлю задание';
  if (phase === 'upload') return 'Загружаю исходник';
  if (phase === 'sampling') return progress?.steps ? `Рисую ${progress.step ?? 0} из ${progress.steps}` : 'Рисую';
  if (phase === 'done') return 'Готово';
  if (phase === 'cancelled') return 'Отменено';
  if (phase === 'failed') return 'Ошибка';
  return 'Запускаю';
}
