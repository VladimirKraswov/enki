// Pure stream reducer: normalizes OpenCode events into per-session chat state.
// Keyed by session/message/part ids; deduplicates replayed events; tolerates
// deltas that arrive before the part snapshot (creates a provisional part).

import type {
  Message,
  MessagePart,
  PermissionRequest,
  QuestionRequest,
  ServerEvent,
  SessionStatus,
} from "../api/types";
import { normalizeStatusType } from '../api/types';

import { observeTask, type DispatchTiming, type TaskObservation } from '../diagnostics/tasks';
import { describeMessageError, isAbortedError } from '../chat/errors';
export { describeMessageError } from '../chat/errors';

import { indexMessage } from '../chat/requestIndex';

export interface SessionChatState {
  pendingTiming?: DispatchTiming;
  taskObservations?: Record<string, TaskObservation>;
  messageOrder: string[];
  messages: Record<string, Message>;
  partsByMessage: Record<string, string[]>;
  parts: Record<string, MessagePart>;
  /** Changes to message metadata and ordering, independent of token deltas. */
  messageRevision?: number;
  status: SessionStatus;
  lastError: string | null;
  /** Last successful/attempted context compaction. Its post-compaction size is
   * the only valid measurement until a newer assistant response supplies usage. */
  compaction?: { tokensBefore: number | null; tokensAfter: number | null; at: number } | null;
  lastEventAt: number;
  /** Stable sidebar order timestamp: new user turn and settle, never token deltas. */
  orderAt: number;
  /** Supported outcome of the latest settled run (`session.outcome`); cleared when a new run starts. */
  lastOutcome?: RunOutcomeView | null;
  /** Bumped whenever a `patch` part is added, changed or removed: an O(1)
   * "files touched" signal instead of scanning every part on each delta. */
  patchRevision?: number;
}

export interface RunOutcomeView {
  verification?: string;
  checks?: string[];
  commandID: string | null;
  state: "completed" | "failed" | "cancelled";
  reason: string | null;
  error: string | null;
}

export interface ChatRootState {
  sessions: Record<string, SessionChatState>;
  permissions: Record<string, PermissionRequest>;
  questions: Record<string, QuestionRequest>;
  sessionPatched: Record<string, number>; // session -> bump counter on session.updated/diff
  seenEventIds: string[];
  seenEventIndex: Record<string, true>;
}

export function emptySessionChat(): SessionChatState {
  return {
    messageOrder: [],
    messages: {},
    partsByMessage: {},
    parts: {},
    status: { type: "idle" },
    lastError: null,
    compaction: null,
    lastEventAt: 0,
    orderAt: 0,
  };
}

export function emptyChatRoot(): ChatRootState {
  return {
    sessions: {},
    permissions: {},
    questions: {},
    sessionPatched: {},
    seenEventIds: [],
    seenEventIndex: {},
  };
}

const DEDUPE_CAP = 4000;

function seen(root: ChatRootState, id: string | undefined): boolean {
  if (!id) return false;
  if (root.seenEventIndex[id]) return true;
  root.seenEventIndex[id] = true;
  root.seenEventIds.push(id);
  if (root.seenEventIds.length > DEDUPE_CAP) {
    for (const drop of root.seenEventIds.splice(
      0,
      root.seenEventIds.length - DEDUPE_CAP,
    )) {
      delete root.seenEventIndex[drop];
    }
  }
  return false;
}

function sessionSlot(root: ChatRootState, sessionID: string): SessionChatState {
  return (root.sessions[sessionID] ??= emptySessionChat());
}

function bumpPatches(state: SessionChatState, ...parts: (MessagePart | undefined)[]): void {
  if (parts.some((part) => part?.type === "patch")) state.patchRevision = (state.patchRevision ?? 0) + 1;
}

function upsertPart(state: SessionChatState, part: MessagePart): void {
  if (!part?.id || !part.messageID) return;
  const existing = state.parts[part.id];
  bumpPatches(state, part, existing);
  if (!existing) {
    state.parts[part.id] = part;
    const order = (state.partsByMessage[part.messageID] ??= []);
    if (!order.includes(part.id)) order.push(part.id);
  } else {
    // Keep accumulated streaming text if snapshot arrives with stale/empty text.
    const merged = { ...existing, ...part };
    if (
      existing.type === "text" &&
      (part.text === undefined || part.text === "") &&
      existing.text
    ) {
      merged.text = existing.text;
    }
    if (
      existing.type === "reasoning" &&
      (part.text === undefined || part.text === "") &&
      existing.text
    ) {
      merged.text = existing.text;
    }
    if (
      part.type === "tool" &&
      part.state?.status === "pending" &&
      existing.state &&
      existing.state.status !== "pending"
    ) {
      merged.state = existing.state;
    }
    state.parts[part.id] = merged;
    if (!state.partsByMessage[part.messageID]) {
      (state.partsByMessage[part.messageID] ??= []).push(part.id);
    }
  }
  if(part.type==='text' && !part.synthetic && !part.ignored && state.messages[part.messageID]?.role==='user') indexMessage(state,part.messageID);
}

/** Apply one server event. Mutates `root` (callers keep the outer React state frozen by cloning shallowly). */
export function reduceEvent(root: ChatRootState, event: ServerEvent): boolean {
  const props = (event.properties ?? {}) as Record<string, unknown>;
  const sessionID =
    typeof props.sessionID === "string" ? props.sessionID : undefined;
  let changed = false;

  switch (event.type) {
    case "message.updated": {
      const info = props.info as Message | undefined;
      if (!info?.id || !info.sessionID) break;
      if (seen(root, event.id)) break;
      const slot = sessionSlot(root, info.sessionID);
      const isNew = !slot.messages[info.id];
      if (isNew) slot.messageOrder.push(info.id);
      const prev = slot.messages[info.id];
      slot.messages[info.id] = prev ? { ...prev, ...info } : info;
      slot.messageRevision = (slot.messageRevision ?? 0) + 1;
      // Stop/error banners belong to the run that produced them. A new user
      // request or a newer assistant step supersedes an older terminal state;
      // otherwise a stopped step stays on screen after the run has continued.
      if (info.role === "user" && isNew) {
        slot.lastError = null;
        slot.lastOutcome = null;
        slot.orderAt = Date.now();
      }
      if (info.role === "assistant") {
        if (info.error) {
          // A delayed update for an old step must not resurrect a banner after
          // a newer assistant step has already started.
          const newer = slot.messageOrder.some(id =>
            id !== info.id && (slot.messages[id]?.time?.created ?? 0) > (info.time?.created ?? 0));
          // An abort event can arrive after the same session has already
          // started a continuation. It is history, not the current status.
          if (!newer && !(isAbortedError(info.error) && slot.status.type === "busy"))
            slot.lastError = describeMessageError(info.error);
        } else if (isNew) {
          slot.lastError = null;
        }
      }
      slot.lastEventAt = Date.now();
      changed = true;
      break;
    }
    case "message.part.updated": {
      const part = props.part as MessagePart | undefined;
      // A part without its own session must not open a slot keyed "undefined":
      // that phantom session would then receive status//error reconciliation.
      if (!part?.id || typeof part.sessionID !== "string" || !part.sessionID)
        break;
      if (seen(root, event.id)) break;
      const slot = sessionSlot(root, part.sessionID);
      upsertPart(slot, part);
      slot.lastEventAt = Date.now();
      changed = true;
      break;
    }
    case "message.part.delta": {
      const { messageID, partID, field, delta, partType } = props as {
        messageID?: string;
        partID?: string;
        field?: string;
        delta?: string;
        /** Reasoning streams as deltas too; a provisional part keeps its kind. */
        partType?: string;
      };
      if (
        !sessionID ||
        !messageID ||
        !partID ||
        field !== "text" ||
        typeof delta !== "string"
      )
        break;
      if (seen(root, event.id)) break;
      const slot = sessionSlot(root, sessionID);
      const part = slot.parts[partID];
      if (part) {
        slot.parts[partID] = { ...part, text: (part.text ?? "") + delta };
      } else {
        // Provisional part; the authoritative snapshot merges later without losing text.
        upsertPart(slot, {
          id: partID,
          sessionID,
          messageID,
          type: partType === "reasoning" ? "reasoning" : "text",
          text: delta,
        });
      }
      slot.lastEventAt = Date.now();
      changed = true;
      break;
    }
    case "message.part.removed": {
      const partID = props.partID as string | undefined;
      if (!sessionID || !partID) break;
      const slot = root.sessions[sessionID];
      if (slot?.parts[partID]) {
        bumpPatches(slot, slot.parts[partID]);
        const msg = slot.parts[partID].messageID;
        slot.partsByMessage[msg] = (slot.partsByMessage[msg] ?? []).filter(
          (p) => p !== partID,
        );
        delete slot.parts[partID];
        changed = true;
      }
      break;
    }
    case "message.removed": {
      const messageID = props.messageID as string | undefined;
      if (!sessionID || !messageID) break;
      const slot = root.sessions[sessionID];
      if (slot?.messages[messageID]) {
        delete slot.messages[messageID];
        slot.messageOrder = slot.messageOrder.filter((m) => m !== messageID);
        slot.messageRevision = (slot.messageRevision ?? 0) + 1;
        bumpPatches(slot, ...(slot.partsByMessage[messageID] ?? []).map((pid) => slot.parts[pid]));
        for (const pid of slot.partsByMessage[messageID] ?? [])
          delete slot.parts[pid];
        delete slot.partsByMessage[messageID];
        changed = true;
      }
      break;
    }
    case "session.compaction":
    case "session.compacted": {
      if (!sessionID) break;
      if (seen(root, event.id)) break;
      const slot = sessionSlot(root, sessionID);
      const before = typeof props.tokensBefore === "number" && Number.isFinite(props.tokensBefore) ? props.tokensBefore : null;
      const after = typeof props.tokensAfter === "number" && Number.isFinite(props.tokensAfter) && props.tokensAfter >= 0 ? props.tokensAfter : null;
      if (slot.status.type === "waiting") slot.status = { type: "idle" };
      if (props.ok === false) {
        slot.lastError = typeof props.error === "string" && props.error ? props.error.slice(0, 2000) : "Сжатие контекста не удалось.";
      } else {
        slot.compaction = { tokensBefore: before, tokensAfter: after, at: Date.now() };
        slot.lastError = null;
      }
      changed = true;
      break;
    }
    case "session.status": {
      if (!sessionID) break;
      const slot = sessionSlot(root, sessionID);
      const previous = slot.status;
      slot.status = normalizeStatusType(props.status);
      if (slot.status.type === "busy") {
        slot.lastError = null; slot.lastOutcome = null;
        if (previous.type !== "busy" && previous.type !== "retry" && previous.type !== "waiting") slot.orderAt = Date.now();
      }
      changed = true;
      break;
    }
    case "session.outcome": {
      // Older runtimes and journal replay may report a withdrawn steer here.
      if (!sessionID || props.reason === 'correction-cancelled') break;
      const state = props.state;
      if (state !== "completed" && state !== "failed" && state !== "cancelled") break;
      if (seen(root, event.id)) break;
      const slot = sessionSlot(root, sessionID);
      const reason = typeof props.reason === "string" ? props.reason : null, error = typeof props.error === "string" ? props.error.slice(0, 2000) : null;
      const labels:Record<string,string>={test:'Тесты',build:'Сборка',write:'Запись',publication:'Команда публикации',installation:'Запрос установки'};
      const checks=Array.isArray(props.evidence)?props.evidence.slice(-6).flatMap(item=>{
        if(!item||typeof item.kind!=='string'||!Object.prototype.hasOwnProperty.call(labels,item.kind)||!Number.isSafeInteger(item.version)||typeof item.operation!=='string')return [];
        const status=item.result==='ok'?'успех':item.result==='failed'?'ошибка':'не подтверждено';
        const digest=typeof item.digest==='string'&&/^[a-f0-9]{12}$/.test(item.digest)?` · ${item.digest}`:'';
        return [`${labels[item.kind]} · ${status} · версия ${item.version} · ${item.operation.slice(0,80)}${digest}`];
      }):[];
      slot.lastOutcome = { ...(checks.length?{checks}:{}),commandID: typeof props.commandID === "string" ? props.commandID : null, state, reason, error,
        ...(typeof props.verification==='string'?{verification:props.verification.slice(0,420)}:{}) };
      slot.orderAt = Date.now();
      if (state === "completed") slot.lastError = null;
      // A run that ended without any answer has no other visible sign; an
      // output-limit stop already shows its OutputLimitNotice on the message.
      if (state === "failed" && (reason === "no_answer" || reason === "terminated" || reason === "goal_incomplete" || reason === "verification") && error) slot.lastError = error;
      changed = true;
      break;
    }
    case "session.idle": {
      if (!sessionID) break;
      const slot = sessionSlot(root, sessionID);
      if (slot.status.type !== "idle") slot.orderAt = Date.now();
      slot.status = { type: "idle" };
      changed = true;
      break;
    }
    case "session.error": {
      // An unattributed error cannot be shown in any conversation; recording it
      // under the empty key only created a slot the UI can never surface.
      if (!sessionID) break;
      const slot = sessionSlot(root, sessionID);
      slot.status = { type: "idle" };
      // Runtime errors (e.g. HubLeaseLost) carry their own Russian message.
      slot.lastError = describeMessageError(props.error) || "Ошибка сессии агента.";
      changed = true;
      break;
    }
    case "session.updated":
    case "session.diff": {
      if (!sessionID) break;
      root.sessionPatched[sessionID] =
        (root.sessionPatched[sessionID] ?? 0) + 1;
      changed = true;
      break;
    }
    case "permission.asked":
    case "permission.v2.asked": {
      const req = props as unknown as PermissionRequest;
      if (!req?.id || !req.sessionID) break;
      root.permissions[req.id] = req;
      changed = true;
      break;
    }
    case "permission.replied":
    case "permission.v2.replied": {
      const id = props.requestID as string | undefined;
      if (id && root.permissions[id]) {
        delete root.permissions[id];
        changed = true;
      }
      break;
    }
    case "question.asked":
    case "question.v2.asked": {
      const req = props as unknown as QuestionRequest;
      if (!req?.id || !req.sessionID) break;
      root.questions[req.id] = req;
      changed = true;
      break;
    }
    case "question.replied":
    case "question.rejected":
    case "question.v2.replied":
    case "question.v2.rejected": {
      const id = props.requestID as string | undefined;
      if (id && root.questions[id]) {
        delete root.questions[id];
        changed = true;
      }
      break;
    }
    default:
      break;
  }
  if (changed) {
    const sid = sessionID ?? (props.info as Message | undefined)?.sessionID ?? (props.part as MessagePart | undefined)?.sessionID;
    if (sid && root.sessions[sid]) observeTask(root.sessions[sid], event, Date.now());
  }
  return changed;
}

/**
 * Absolute paths touched by `patch` parts of a session. Verified against 1.18.18:
 * `/session/{id}/diff` can legitimately return [] even after a successful write tool,
 * while the stream's patch parts carry the real file list — this is the only truthful
 * per-session change signal, so the UI must use it rather than claim "no changes".
 */
export function sessionPatchFiles(
  slot: SessionChatState | undefined,
): string[] {
  if (!slot) return [];
  const out = new Set<string>();
  for (const id of Object.keys(slot.parts)) {
    const part = slot.parts[id] as MessagePart & { files?: unknown };
    if (part.type === "patch" && Array.isArray(part.files)) {
      for (const f of part.files) if (typeof f === "string") out.add(f);
    }
  }
  return [...out];
}

/** Replace one session's history from authoritative server data (initial load + resync). */
export function applyHistory(
  root: ChatRootState,
  sessionID: string,
  messages: Array<{ info: Message; parts: MessagePart[] }>,
): void {
  const previous = root.sessions[sessionID];
  const slot = emptySessionChat();
  slot.pendingTiming = previous?.pendingTiming;
  slot.taskObservations = previous?.taskObservations;
  slot.status = previous?.status ?? { type: "idle" };
  slot.lastError = previous?.lastError ?? null;
  slot.compaction = previous?.compaction ?? null;
  slot.lastOutcome = previous?.lastOutcome ?? null;
  slot.orderAt = previous?.orderAt ?? 0;
  // Monotonic across reloads, so a re-read with patch parts is never "unchanged".
  slot.patchRevision = previous?.patchRevision;
  // The replacement drops every previous part. If any was a patch, the set of
  // touched files may have shrunk (even to none, which no upsert below would
  // signal): invalidate once. O(parts) per authoritative load, never per token.
  if (previous && Object.values(previous.parts).some((part) => part?.type === "patch"))
    slot.patchRevision = (slot.patchRevision ?? 0) + 1;
  for (const { info, parts } of messages) {
    if (!slot.messages[info.id]) slot.messageOrder.push(info.id);
    slot.messages[info.id] = info;
    for (const part of parts) upsertPart(slot, part);
  }
  root.sessions[sessionID] = slot;
}

/** Merge an older history page (pagination cursor) without reordering or dropping newer live messages. */
export function prependHistory(
  root: ChatRootState,
  sessionID: string,
  messages: Array<{ info: Message; parts: MessagePart[] }>,
): void {
  const slot = sessionSlot(root, sessionID);
  const fresh: string[] = [];
  for (const { info, parts } of messages) {
    if (!slot.messages[info.id]) {
      fresh.push(info.id);
      slot.messages[info.id] = info;
    } else {
      slot.messages[info.id] = info;
    }
    for (const part of parts) upsertPart(slot, part);
  }
  if (fresh.length > 0) slot.messageOrder = [...fresh, ...slot.messageOrder];
  if (messages.length > 0) slot.messageRevision = (slot.messageRevision ?? 0) + 1;
}

export function pendingForSession(
  root: ChatRootState,
  sessionID: string,
): {
  permissions: PermissionRequest[];
  questions: QuestionRequest[];
} {
  return {
    permissions: Object.values(root.permissions).filter(
      (p) => p.sessionID === sessionID,
    ),
    questions: Object.values(root.questions).filter(
      (q) => q.sessionID === sessionID,
    ),
  };
}

/** Reconcile a history snapshot with live parts without applying a delta twice.
 * The HTTP snapshot may already contain those tokens. Prefer the more advanced
 * prefix, and keep changes to other sessions out of this reconciliation.
 */
export function reconcileHistoryEvents(
  root: ChatRootState,
  sessionID: string,
  live: SessionChatState | undefined,
  events: ServerEvent[],
): void {
  const partIDs = new Set<string>();
  for (const event of events) {
    const props = event.properties as
      | {
          sessionID?: string;
          part?: MessagePart;
          info?: Message;
          partID?: string;
        }
      | undefined;
    if (
      !props ||
      (props.sessionID ?? props.part?.sessionID ?? props.info?.sessionID) !==
        sessionID
    )
      continue;
    if (event.type.startsWith("message.part.")) {
      const id = props.part?.id ?? props.partID;
      if (typeof id === "string") partIDs.add(id);
      continue;
    }
    reduceEvent(root, { ...event, id: undefined });
  }
  const target = root.sessions[sessionID];
  if (!target || !live) return;
  for (const id of partIDs) {
    const current = live.parts[id];
    if (!current) {
      bumpPatches(target, target.parts[id]);
      delete target.parts[id];
      for (const messageID of Object.keys(target.partsByMessage))
        target.partsByMessage[messageID] = target.partsByMessage[
          messageID
        ].filter((p) => p !== id);
      continue;
    }
    const snapshot = target.parts[id];
    if (
      typeof snapshot?.text === "string" &&
      typeof current.text === "string" &&
      snapshot.text.startsWith(current.text)
    )
      continue;
    upsertPart(target, current);
  }
}
