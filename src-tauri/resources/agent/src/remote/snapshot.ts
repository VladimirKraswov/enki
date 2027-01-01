// Remote snapshot authority. This module reads Runtime state only; it never
// executes work and never rewrites the full local transcript.
import type { Runtime } from "../core/runtime.ts";
import {workerList} from '../extensions/workers.ts';
import { providers } from "../models/catalog.ts";
import { sessionDTO } from "../sessions/catalog.ts";
import type { MessageDTO } from "../protocol.ts";
import { budgetSettings } from '../context-budget.ts';
import { createHash } from 'node:crypto';
import {chatRoots,managedChat} from './projects.ts';
import {scheduleSummary} from './schedules.ts';

function boundedMessages(messages: MessageDTO[], textLimit = 30_000): MessageDTO[] {
  return messages.map(message => ({ ...message, parts: message.parts.map(part => {
    // Remote history shows an attachment's name/type, not another copy of its
    // bytes inside every 1-second snapshot. The local transcript keeps the URL.
    if (part.type === "file") {
      const { url: _url, ...rest } = part;
      return { ...rest, filename: part.filename || (part.mime?.startsWith("image/") ? "изображение" : "файл") };
    }
    if ((part.type === "text" || part.type === "reasoning") && typeof part.text === "string" && part.text.length > textLimit)
      return { ...part, text: "[… начало сокращено для Remote …]\n" + part.text.slice(-textLimit) };
    return part.type === "tool" && part.state
      ? { ...part, state: { ...part.state, output: typeof part.state.output === "string" ? part.state.output.slice(-12_000) : part.state.output, metadata: undefined } }
      : part;
  }) }));
}

// Hub's whole HTTP body is 2 MiB; leave room for the overview and envelope.
export const REMOTE_DETAIL_BUDGET = 1_200_000;
function remoteBytes(value: unknown): number { return Buffer.byteLength(JSON.stringify(value)); }

export function fitRemoteDetail(detail: Record<string, unknown>): Record<string, unknown> {
  const original = Array.isArray(detail.messages) ? detail.messages as MessageDTO[] : [];
  let messages = boundedMessages(original);
  let result: Record<string, unknown> = { ...detail, messages };
  if (remoteBytes(result) <= REMOTE_DETAIL_BUDGET) return result;
  messages = boundedMessages(original, 4_000);
  result = { ...detail, messages };
  while (messages.length > 1 && remoteBytes(result) > REMOTE_DETAIL_BUDGET) {
    messages = messages.slice(Math.max(1, Math.ceil(messages.length / 2)));
    result = { ...detail, messages };
  }
  if (remoteBytes(result) > REMOTE_DETAIL_BUDGET)
    return { ...detail, messages: [], historyError: "История слишком велика для Remote. Актуальные статус и очередь показаны; полная история доступна на компьютере." };
  return { ...result, historyError: "Показан сокращённый конец истории. Полная история сохранена на компьютере." };
}

export function remoteOverview(runtime: Runtime, updates: unknown): Record<string, unknown> {
  const {harnessProfiles:_private,...settings}=runtime.settings();
  const sessions = runtime.catalog.recent({ archived: false, limit: 200 }).records.map(sessionDTO);
  const roots=chatRoots(runtime.paths);
  return {
    version: runtime.config.version, instance: runtime.instance, startedAt: runtime.startedAt,
    host: runtime.config.host, hostId: runtime.hostId, platform: process.platform,
    capabilities: { createProject: true, liveChat: true, attachments: true, questionFiles:true, firstFiles:true, providerUsage:true, remoteImages: true, queueActions: true, scheduleActions:true, projectlessChat:true, moveSession:true },
    sessions, statuses: runtime.statuses(null),
    providers: providers(runtime.modelRuntime, null, runtime.modelAccess?.snapshot(), undefined, budgetSettings(runtime.settings())),
    settings, chatRoots:roots, projects: runtime.catalog.directories().filter(directory=>!managedChat(directory,roots)),
    questions: runtime.interactions.pendingQuestions(), permissions: runtime.interactions.pendingPermissions(),
    activity: runtime.activity(), queues: runtime.queue.sessions(null), updates,
  };
}

export function remoteDetail(runtime: Runtime, sessionID: string): Record<string, unknown> {
  const record = runtime.catalog.get(sessionID);
  if (!record) return { session: sessionID, missing: true, messages: [] };
  // This live envelope is deliberately independent of history availability.
  const live = {
    session: sessionID, info: sessionDTO(record),
    workers: runtime.db ? workerList(runtime,sessionID) : [],
    preview: runtime.registry.live?.(sessionID)?.remotePreview(),
    context: runtime.registry.live?.(sessionID)?.usage?.() ?? null,
    schedules:runtime.scheduler.list({sessionID}).tasks.map(t=>({...scheduleSummary(t),directoryMismatch:t.directory!==record.directory})),
    queue: runtime.queue.state(sessionID), status: runtime.statuses(record.directory)[sessionID] ?? { type: "idle" },
    questions: runtime.interactions.pendingQuestions(record.directory).filter(q => q.sessionID === sessionID),
    permissions: runtime.interactions.pendingPermissions(record.directory).filter(p => p.sessionID === sessionID),
  };
  try {
    // Intermediate assistant entries are durable before the whole turn touches
    // the catalog. Include the translator revision so Remote sees each step.
    const stamp = `${record.updated ?? 0}:${live.preview?.historyRevision ?? 0}`;
    const cached = historyCache.get(runtime);
    let messages: MessageDTO[];
    if (cached?.session === sessionID && cached.stamp === stamp) messages = cached.messages;
    else {
      messages = runtime.registry.historyPage(record, 100).messages;
      historyCache.set(runtime, { session: sessionID, stamp, messages });
    }
    return fitRemoteDetail({ ...live, messages });
  } catch {
    return { ...live, messages: [], historyError: "Не удалось прочитать историю для Remote. Актуальные статус и очередь показаны; откройте историю на компьютере." };
  }
}

const historyCache = new WeakMap<Runtime, { session: string; stamp: string; messages: MessageDTO[] }>();

/** Read only an exact image part from this session's visible history. No arbitrary
 * filesystem paths, network URLs or model calls can be requested by a browser.
 * Chunks fit the existing 256 KiB command receipt; snapshots remain byte-free. */
export function readRemoteImage(runtime: Runtime, sessionID: string, payload: Record<string, unknown>): Record<string, unknown> {
  const record=runtime.catalog.get(sessionID);
  if(!record || typeof payload.message!=='string' || typeof payload.part!=='string' || payload.message.length>512 || payload.part.length>512)
    throw Error('Изображение не найдено в этом чате.');
  const messages=runtime.registry.historyPage(record,100).messages;
  const part=messages.find(m=>m.info.id===payload.message)?.parts.find(p=>p.id===payload.part);
  const url=part?.type==='file' ? part.url : undefined;
  if(typeof url!=='string' || url.length>32_000_000 || !/^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/.test(url))
    throw Error('Изображение недоступно или слишком велико для удалённого просмотра.');
  const offset=payload.offset ?? 0;
  if(typeof offset!=='number' || !Number.isSafeInteger(offset) || offset<0 || offset>=url.length)
    throw Error('Некорректный фрагмент изображения.');
  const next=Math.min(url.length,offset+192*1024);
  return {data:url.slice(offset,next),offset,next,total:url.length,
    digest:createHash('sha256').update(url).digest('hex'),filename:part!.filename || 'изображение'};
}
