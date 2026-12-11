import type { AppState } from "./types";

/** Loaded inactive chat transcripts kept in WebView memory (see evictInactiveTranscripts). */
export const RETAINED_TRANSCRIPTS = 12;
/** Idle slots of other chats that were only streamed (never history-loaded). */
export const RETAINED_STREAM_SLOTS = 12;

/** Pure eviction decision; the store alone commits the change. Never touch disk history. */
export function transcriptVictims(state: Pick<AppState, "chat" | "statuses" | "activeSessionId">,
  loaded: ReadonlySet<string>, activityType: (id: string) => string | undefined): string[] {
  const { chat, statuses, activeSessionId } = state;
  const excess = loaded.size - RETAINED_TRANSCRIPTS;
  // Slots of other chats built only from live events (background runs, timers)
  // are bounded too; their history reloads authoritatively when opened.
  const streamOnly = Object.keys(chat.sessions).filter((id) => !loaded.has(id));
  if (excess <= 0 && streamOnly.length <= RETAINED_STREAM_SLOTS) return [];
  const waiting = new Set([...Object.values(chat.permissions), ...Object.values(chat.questions)].map((item) => item.sessionID));
  const held = (id: string) => {
    const status = activityType(id) ?? statuses[id]?.type;
    return id === activeSessionId || status === "busy" || status === "retry" || status === "waiting" || waiting.has(id);
  };
  const victims: string[] = [];
  for (const id of loaded) {
    if (victims.length >= excess) break;
    if (held(id)) continue;
    victims.push(id);
  }
  // Attention (error/failed outcome) and a pending dispatch measurement stay visible.
  const releasable = streamOnly.filter((id) => {
    const slot = chat.sessions[id];
    return !held(id) && !slot.lastError && !slot.pendingTiming && slot.lastOutcome?.state !== "failed";
  }).sort((a, b) => chat.sessions[a].lastEventAt - chat.sessions[b].lastEventAt);
  victims.push(...releasable.slice(0, Math.max(0, releasable.length - RETAINED_STREAM_SLOTS)));
  return victims;
}
