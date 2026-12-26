import { isModelRef, SCHEDULE_MAX_ATTEMPTS, type ScheduleDTO } from "../protocol.ts";

export const MAX_MINUTES = 10080;
export const MAX_ATTEMPTS = SCHEDULE_MAX_ATTEMPTS;

const bounded = (s: unknown, max: number): s is string => typeof s === "string" && !!s.trim() && s.length <= max;

export function validSchedule(value: unknown): value is ScheduleDTO {
  if (!value || typeof value !== "object") return false;
  const t = value as ScheduleDTO;
  return bounded(t.id, 128) && bounded(t.directory, 4096) && bounded(t.sessionID, 512) && bounded(t.title, 120) && bounded(t.prompt, 20000)
    && Number.isInteger(t.minutes) && t.minutes >= 1 && t.minutes <= MAX_MINUTES && (t.mode === "once" || t.mode === "repeat")
    && (t.runAt === undefined || (Number.isFinite(t.runAt) && t.runAt >= 0)) && (t.requestKey === undefined || bounded(t.requestKey, 128))
    && (t.followChat===undefined||typeof t.followChat==='boolean') && isModelRef(t.model) && typeof t.enabled === "boolean" && Number.isFinite(t.nextAt)
    && (t.lastAt === undefined || Number.isFinite(t.lastAt))
    && ["ready", "waiting", "dispatching", "sent", "error"].includes(t.state)
    && (t.detail === undefined || (typeof t.detail === "string" && t.detail.length <= 2000))
    && (t.attempt === undefined || (Number.isInteger(t.attempt) && t.attempt >= 1 && t.attempt < MAX_ATTEMPTS));
}
