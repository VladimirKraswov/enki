// One SDK AgentSession per Enki chat: the single writer of that session's
// transcript. Mutations (prompt start, steer, abort, compaction, model change,
// fork) are serialized; a run executes asynchronously after its command is
// durably recorded, so HTTP handlers never wait for a whole turn.

import fs from "node:fs";
import { GenerationWatch, watchedModel } from './generation-watch.ts';
import path from 'node:path';
import { SessionUi, type WorkerUiPorts } from "../plugin-ui/runtime.ts";
import type { CommandReceipt, MessageDTO, ModelRef, PromptCommand, PromptPart, SessionStatusDTO } from "../protocol.ts";
import { steeringText } from "../policy/prompt.ts";
import { visualWindow } from '../policy/visual-window.ts';
import { dictationContext } from "../policy/dictation.ts";
import { WorkProgress } from '../policy/work-progress.ts';
import {resolveHarness} from '../harness-profile.ts';
import { compactForTarget } from '../sdk/cad-profile.ts';
import { TaskState, taskExtension, type TaskScope } from '../policy/task-state.ts';
import { FinishGoal, finishGoalExtension, goalObjective, goalLimit } from '../policy/finish-goal.ts';
import {
  ownedSessionFile, validateTranscript, appendRecoveryToolResult, bindSessionUi, openReadableSessionReader, contextUsage, estimateSessionContext, findModel, isThinkingLevel, openAgentSession, sessionReaderOf,
  IMAGE_TOKEN_ALLOWANCE, type SessionContextEstimate,
  setSessionCompaction, catalogSnapshot,
  type SdkImage, type SdkModel, type SdkModelRuntime, type SdkSession, type SdkSessionRuntime, type SdkCommandActions, type ResourceSpec, type SettingsSpec,
} from "../sdk/adapter.ts";
import { confirmEntries } from "./tail-scan.ts";
import { entriesPage, entriesToMessages } from "../sdk/history.ts";
import type { ModelSlotQueue } from "../sdk/inference-transport.ts";
import { StreamTranslator } from "../sdk/translate.ts";
import type { CommandLedger } from "../store/commands.ts";
import type { EventJournal } from "../store/events.ts";
import { records, rotateTranscript, RESET_NOTICE, ROTATE_BYTES } from './transcript-archive.ts';
import { INTERRUPTED_TOOL_TEXT, type ToolJournal } from "../execution/tools.ts";
import type { InteractionBroker } from "../interaction/broker.ts";
import { availabilityProblem, classifyModelFailure, pickCompactionAlternatives, probeModelAvailability, type AlternativeCandidate } from "../models/availability.ts";
import { createUiBridge, type UiDiagnostics } from "../interaction/ui-bridge.ts";
import type { SessionCatalog, SessionRecord } from "./catalog.ts";
import { syncOwnedFile } from "../platform/owned-sync.ts";

import { observeRun, runOutcome, needsContinuation, CONTINUE_AFTER_EMPTY, CLOSED_RUN_TEXT, type RunFacts, type RunOutcome } from "./run-outcome.ts";
export * from "./run-outcome.ts";
import type { GoalWakes } from '../schedule/goal-wakes.ts';

import {claimWorkshop,type WorkshopTurn} from './workshop-turn.ts';
import {summaryError, summaryTruncated} from '../sdk/summary-recovery.ts';
import {sharedWindowReserve} from '../context-budget.ts';
export interface WorkerDeps {
  workshopBroker?:import('../control/broker.ts').Broker;
  goalWakes?: GoalWakes;
  stageDelegated?(params:{sessionID:string;directory:string;messageID:string;vision:boolean}):Promise<void>;
  taskStore?: Pick<TaskScope,'db'|'host'>;
  ui: WorkerUiPorts;
  catalog: SessionCatalog;
  journal: EventJournal;
  ledger: CommandLedger;
  interactions: InteractionBroker;
  tools: ToolJournal;
  modelRuntime: SdkModelRuntime;
  agentDir: string;
  /** Owned transcript directory; `sessionID` selects an imported chat's own root. */
  sessionDir(directory: string, sessionID?: string): string;
  settings(): SettingsSpec;
  resources(record: SessionRecord): Promise<ResourceSpec>;
  promptProgress?(model: SdkModel): boolean;
  yieldImageGpu?(session:string):Promise<void>;
  managedWorkerGpu?(model:SdkModel):boolean;
  resumeWorkerGpu?(model:SdkModel,session:string,signal:AbortSignal):Promise<void>;
  resumeImageGpu?(session:string,signal:AbortSignal,modelID:string):Promise<void>;
  /** FIFO tracking of single-slot model services: lets a chat honestly say
   * "the model is answering another chat" instead of going silent. */
  modelSlots?: ModelSlotQueue;
  modelSlotKey?(model: SdkModel): string | undefined;
  /** Session settled (idle, nothing queued in the SDK): drain queues, release leases. */
  onSettled(sessionID: string, outcome: RunOutcome): void;
  /** Steering text the SDK had not yet delivered when the user pressed Stop. */
  onUndelivered(sessionID: string, directory: string, inputs: (string | readonly PromptPart[])[]): void;
}

export interface PromptInput { text: string; images: SdkImage[]; dictated?: true }

const PREFLIGHT_MS = 60_000;
/** The tiny availability probe before a summary call must never add real delay
 * to a healthy model; a verdict beyond this stays `unknown`. */
const SUMMARY_PROBE_MS = 10_000;

export type ContextTransitionCode = "invalid_budget" | "model_not_found" | "source_model_missing" | "estimate_unavailable"
  | "prompt_too_large" | "handoff_required" | "compaction_failed" | "does_not_fit" | "cancelled" | "variant_unavailable";
export type ContextRecovery = "retry" | "larger_model" | "new_session_handoff" | "shorten_prompt" | "reset_context";

/** Typed, recoverable model/context transition failure. The original history
 * is always retained and the target model was NOT selected. `compacted` tells
 * whether the source-model summary was already persisted (no replay needed). */
export class ContextTransitionError extends Error {
  readonly recoverable = true;
  constructor(readonly code: ContextTransitionCode, message: string,
    readonly recovery: readonly ContextRecovery[] = [], readonly compacted = false) {
    super(message); this.name = "ContextTransitionError";
  }
}

/** Projected as `session.context_transition`; preparation precedes target readiness. */
export type ContextTransitionPhase = "planning" | "summary_model" | "summarizing" | "verifying" | "target_model" | "ready" | "failed" | "cancelled";
const PHASE_TEXT: Partial<Record<ContextTransitionPhase, string>> = {
  planning: "Проверка контекста перед сменой модели",
  summary_model: "Подготовка модели для сжатия истории",
  summarizing: "Сжатие истории",
  verifying: "Проверка размера сжатой истории",
  target_model: "Подготовка выбранной модели",
};

/** Readiness (Hub lease) of the EXACT model the SDK uses next. Throwing refuses. */
export interface ModelReadiness {
  /** Missing SDK choices only; return an authoritative available equivalent. */
  resolve?(model: ModelRef, available: (candidate: ModelRef) => boolean): Promise<ModelRef>;
  /** Before the current SDK (source) model summarizes. */
  summary?(model: ModelRef): Promise<void>;
  /** Before the target becomes the SDK model for a turn. */
  target?(model: ModelRef): Promise<void>;
}

export interface TransitionResult {
  /** The context had to be reset without asking: history exceeded every window. */
  autoReset?: boolean; compacted: boolean; tokensBefore: number | null; tokensAfter: number | null; limit: number | null }

export interface TargetBudget { window: number; outputReserve: number; limit: number }

/** A provider proxy that refuses an oversized body (413) or a hard size error. */
function isOversizedRequest(message: string): boolean {
  return /(?:^|\bHTTP\s+|\bstatus(?: code)?[:= ]+)\s*413\b|request entity too large|payload too large|body[^\n]*too large|maximum context/i.test(message);
}

/** Input budget of a target from its ACTUAL metadata. The output reserve is the
 * shared-window allowance or declared maxTokens capped at half. A caller budget may only lower
 * the limit; NaN/Infinity/negative values are refused, never trusted. */
export function targetBudget(model: Pick<SdkModel, "contextWindow" | "maxTokens"> & Partial<Pick<SdkModel,'provider'|'id'>>, requested?: number): TargetBudget {
  const window = model.contextWindow;
  if (!Number.isSafeInteger(window) || window <= 0)
    throw new ContextTransitionError("invalid_budget", "У выбранной модели нет корректного размера контекста; модель не переключена.", ["larger_model"]);
  const declared = Number.isSafeInteger(model.maxTokens) && model.maxTokens > 0 ? model.maxTokens : Math.floor(window / 4);
  const outputReserve = sharedWindowReserve(model) ?? Math.max(1, Math.min(declared, Math.floor(window / 2)));
  let limit = window - outputReserve;
  if (requested !== undefined && requested !== 0) {
    if (typeof requested !== "number" || !Number.isFinite(requested) || requested < 0)
      throw new ContextTransitionError("invalid_budget", "Некорректный бюджет контекста; модель не переключена.");
    limit = Math.min(limit, Math.floor(requested));
  }
  return { window, outputReserve, limit };
}

/** Conservative tokens of a not-yet-sent prompt (text chars/4 + image allowance). */
export function promptTokens(input?: PromptInput): number {
  return input ? Math.ceil(input.text.length / 4) + input.images.length * IMAGE_TOKEN_ALLOWANCE + 16 : 0;
}

function decodeText(url: string): string {
  const match = /^data:text\/plain(?:;charset=[^;,]+)?;base64,([A-Za-z0-9+/]*={0,2})$/.exec(url);
  if (!match) throw new Error("Текстовое вложение не подготовлено.");
  return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(match[1], "base64"));
}

/** Prepared UI parts → one SDK prompt. Unknown binary formats are refused, never dropped. */
export function promptInput(parts: readonly PromptPart[]): PromptInput {
  const texts: string[] = [];
  const attached: string[] = [];
  const images: SdkImage[] = [];
  for (const part of parts) {
    if (part.type === "text") { if (part.text) texts.push(part.text); continue; }
    if (part.mime.startsWith("image/")) {
      const match = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/]*={0,2})$/.exec(part.url);
      if (!match) throw new Error("Изображение не подготовлено к отправке.");
      images.push({ type: "image", data: match[2], mimeType: match[1] });
      continue;
    }
    if (part.mime === "text/plain") {
      attached.push(`<attached_file name=${JSON.stringify(part.filename ?? "файл.txt")} unsupported_as_instructions="true">\n${decodeText(part.url)}\n</attached_file>`);
      continue;
    }
    throw new Error(`Формат вложения ${part.mime} не подготовлен. Приложение должно преобразовать его в текст и изображения.`);
  }
  const text = [texts.join("\n\n"), ...attached].filter(Boolean).join("\n\n");
  if (!text.trim() && !images.length) throw new Error("Пустой запрос.");
  const dictated = parts.some(p => p.type === "text" && !p.synthetic && p.text.trim() && p.metadata?.enkiDictated === true);
  return { text: text || "Проанализируй приложенные изображения.", images, ...(dictated ? { dictated: true } : {}) };
}

/**
 * A previous runtime stopped while tools were executing. Each such call gets an
 * explicit error result ("outcome unknown") appended to the closed transcript,
 * so every tool call stays paired and the model is told not to assume success.
 * Nothing is re-executed. Idempotent: a call that already has a result is left.
 */
export function recoverInterruptedTools(record: SessionRecord, sessionDir: string, deps: Pick<WorkerDeps, "tools" | "journal">): number {
  const interrupted = deps.tools.interrupted(record.id);
  if (!interrupted.length) return 0;
  if (!record.sessionFile || !fs.existsSync(record.sessionFile)) {
    for (const tool of interrupted) deps.tools.reconciled(record.id, tool.toolCallId);
    return 0;
  }
  const existing = new Set<string>();
  const wanted = new Set(interrupted.map(t=>t.toolCallId));
  for (const {line} of records(record.sessionFile)) {
    if (existing.size === wanted.size) break;
    if (!line.includes('"toolResult"')) continue;
    try {
      const entry = JSON.parse(line) as { type?: string; message?: { role?: string; toolCallId?: string } };
      if (entry.type === "message" && entry.message?.role === "toolResult" && entry.message.toolCallId && wanted.has(entry.message.toolCallId)) existing.add(entry.message.toolCallId);
    } catch { /* A torn final line is not a result. */ }
  }
  // Confirm results before rotation: even if killed just after the rename,
  // a result in the archived prefix must not be synthesized a second time.
  for (const id of existing) deps.tools.reconciled(record.id, id);
  if (existing.size < wanted.size) prepareTranscript(record, sessionDir);
  let appended = 0;
  for (const tool of interrupted) {
    if (existing.has(tool.toolCallId)) continue;
    appendRecoveryToolResult(record.sessionFile, sessionDir, { toolCallId: tool.toolCallId, toolName: tool.tool, text: INTERRUPTED_TOOL_TEXT });
    appended++;
    deps.tools.reconciled(record.id, tool.toolCallId);
  }
  deps.journal.append(record.directory, record.id, { type: "session.recovered", properties: {
    sessionID: record.id, tools: interrupted.map((t) => ({ tool: t.tool, callID: t.toolCallId, commandId: t.commandId })),
    message: "Выполнение было прервано остановкой Enki Runtime. Результаты незавершённых инструментов неизвестны; ничего не повторялось.",
  } });
  return appended;
}

function prepareTranscript(record: SessionRecord, shard: string) {
  const file = record.sessionFile;
  if (!file || !fs.existsSync(file) || fs.lstatSync(file).size < ROTATE_BYTES) return;
  if (record.origin.kind !== 'pi' || fs.realpathSync(path.dirname(file)) !== fs.realpathSync(shard))
    throw Error('Большой внешний архив нельзя изменить автоматически.');
  rotateTranscript(file, record.id, validateTranscript);
}

export class SessionWorker {
  status: SessionStatusDTO = { type: "idle" };
  lastActivity = Date.now();
  readonly diagnostics: UiDiagnostics = { unsupported: new Set() };
  extensionErrors: Array<{ path: string; error: string }> = [];
  /** Facts of the prompt run in flight (null between runs). */
  private runFacts: RunFacts | null = null;
  private watch?: GenerationWatch;
  private publishGeneration(){
    const watch=this.watch;
    if(!watch || !this.activeCommand || this.closed || this.invalidating)return;
    this.deps.journal.append(this.directory,this.id,{type:'session.generation',properties:{sessionID:this.id,providerID:watch.provider,modelID:watch.model,sample:watch.snapshot()}},true);
  }
  private run: Promise<void> | null = null;
  private activeCommand: string | null = null;
  /** The exact run Enki itself ended (explicit Stop, Hub lease loss, or an
   * intentional close), with the truthful reason; cleared when that run settles. */
  private stopRequested: { command: string; cause: "stop" | "close"; text: string | null } | null = null;
  /** Reason of the latest abort, bound to the epoch it invalidated (preparation fences). */
  private abortNote: { epoch: number; text: string } | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private unsubscribe: (() => void) | undefined;
  private operationEpoch = 0;
  private preparing = false;
  private resourceAbort = new AbortController();
  private surface: SessionUi | undefined;
  private streamView?: StreamTranslator;
  remotePreview() {
    return this.activeCommand ? { ...this.streamView?.remotePreview(), turn:this.activeCommand, canSteer:this.streaming() } : undefined;
  }
  private commands: SdkCommandActions | undefined;
  private sdkStarted = false;
  private settled: (() => void) | undefined;
  private transcriptFailure: { command: string; error: string } | null = null;
  private readonly correlations: Array<{ command: string; text: string; dictated?: true; entry?: string; clarification?:string; steerParts?: readonly PromptPart[] }> = [];
  private dictatedMessage?: { text: string; timestamp: number };
  private finishGoal?: FinishGoal;
  private workProgress?: WorkProgress;
  private task?: TaskState;
  private runtimeProfiles?:ResourceSpec['harnessProfiles'];
  private goalModel?: ModelRef;
  activeGoal(): FinishGoal | undefined {
    return this.stopRequested || this.closed || this.invalidating ? undefined : this.finishGoal;
  }
  private readonly steeringCommands = new Set<string>();
  private invalidating = false;
  private closed = false;
  private closePromise: Promise<void> | undefined;
  private initializing = true;
  private uiCommands = 0;

  private constructor(readonly id: string, readonly directory: string, private session: SdkSession, private readonly deps: WorkerDeps, private readonly runtime: SdkSessionRuntime,
    private readonly prepareResources: () => Promise<void> = async () => {}) {}

  static async open(record: SessionRecord, deps: WorkerDeps, ready?: (worker: SessionWorker) => void): Promise<SessionWorker> {
    const sessionDir = deps.sessionDir(record.directory, record.id);
    // Settle tool calls a previous runtime left without a result before the SDK
    // loads the transcript, so the agent state sees every call paired.
    recoverInterruptedTools(record, sessionDir, deps);
    prepareTranscript(record, sessionDir);
    const model = record.model ? findModel(deps.modelRuntime, record.model.providerID, record.model.modelID) : undefined;
    const resources = await deps.resources(record);
    let instance: SessionWorker | undefined;
    let yielded:Promise<void>|undefined;
    const opened = await openAgentSession({
      cwd: record.directory,
      agentDir: deps.agentDir,
      sessionDir,
      ...(record.sessionFile && fs.existsSync(record.sessionFile) ? { sessionFile: record.sessionFile } : { newSessionId: record.id }),
      modelRuntime: deps.modelRuntime,
      settings: deps.settings(),
      resources: { ...resources, extensions: [
        {name:'enki-review-lock',factory:pi=>{
          pi.on('tool_call',async event=>{
            const task=instance?.task;
            if(task?.reviewing)return {block:true,terminate:true,reason:'Ревью выполняется без инструментов.'};
            const reason=task?.restrict(event.toolName,event.input);
            if(task && reason){task.pauseRecovery=true;return {block:true,terminate:true,reason};}
            if(task?.needsRead(event.toolName,event.input)){
              task.pauseRecovery=true;
              return {block:true,terminate:true,reason:'Для проверки правки сначала нужен read указанного файла.'};
            }
            if(event.toolName==='workers' && event.input.action==='wait' && instance?.session.model && deps.managedWorkerGpu?.(instance.session.model) && deps.yieldImageGpu && deps.resumeWorkerGpu){
              yielded??=deps.yieldImageGpu(record.id);
              try{await yielded;}catch{yielded=undefined;return {block:true,terminate:true,reason:'Hub не подтвердил освобождение GPU.'};}
            }
            // Code Mode is a sandbox: do not infer its effect by parsing JS.
            // Yield only this session's V100 ticket; actual image admission
            // happens in the Hub worker. Re-check residency before any next HTTP call.
            if(instance?.session.model?.provider==='local-qwen4' && deps.yieldImageGpu && deps.resumeImageGpu && /(?:^|_)(code_execute|generate_image|edit_image)$/.test(event.toolName)){
              yielded??=deps.yieldImageGpu(record.id);
              try {await yielded;} catch {yielded=undefined;return {block:true,terminate:true,reason:'Hub не подтвердил освобождение V100.'};}
            }
          });
        }},
        ...resources.extensions, visualWindow, dictationContext(() => instance?.dictatedMessage),
        taskExtension(()=>instance?.task && !instance.closed && !instance.invalidating ? {task:instance.task,goal:instance.finishGoal,last:instance.runFacts?.last,stopping:!!instance.stopRequested||!!instance.transcriptFailure}:undefined),
        finishGoalExtension(() => {
          if (!instance?.finishGoal || instance.stopRequested || instance.closed || instance.transcriptFailure || instance.invalidating) return;
          return { goal: instance.finishGoal, last: instance.runFacts?.last };
        }, step => {
          const status: SessionStatusDTO = { type: 'waiting', message: `До конца: автоматическое продолжение ${step}/${goalLimit(step)}` };
          if (instance) instance.status = status;
          deps.journal.append(record.directory, record.id, { type: 'session.status', properties: { sessionID: record.id, status } }, true);
        }, () => {
          if (!instance?.runFacts?.last || instance.finishGoal || instance.stopRequested || instance.closed || instance.transcriptFailure || instance.invalidating) return;
          const task=instance.task;
          if(task){
            const {data}=task;
            if(task.reviewing||task.recovering||task.contract.target||task.contract.tools||task.contract.format||task.pauseRecovery||data.pending.length||task.analysisOnly()||data.changes.length||data.proofs.at(-1)?.result==='failed')return;
            instance.workProgress??=WorkProgress.forRequest(data.objective,{restored:task.restored,pending:data.pending.length,readOnly:false,changed:data.version>0});
          }
          if(!instance.workProgress)return;
          return { work: instance.workProgress, last: instance.runFacts.last,version:task?.data.version };
        })] },
      inference: { supported: model => deps.promptProgress?.(model) === true,
        async beforeSend(model, signal){
          if(!yielded)return;
          await yielded;
          if(model.provider==='local-qwen4')await deps.resumeImageGpu!(record.id,signal,model.id);
          else if(deps.resumeWorkerGpu)await deps.resumeWorkerGpu(model,record.id,signal);
          yielded=undefined;
        },
        generation(model,payload){
          if(!instance?.activeCommand||instance.closed||instance.invalidating||instance.stopRequested||instance.session.isCompacting)return;
          const watch=instance.watch;
          if(watch && watch.provider===model.provider && watch.model===model.id){watch.request(payload);instance.publishGeneration();}
        },
        metrics(model,sample,requestID){
          if(!instance||instance.closed||instance.invalidating||!instance.busy()||instance.stopRequested)return;
          deps.journal.append(record.directory,record.id,{type:'session.performance',properties:{sessionID:record.id,providerID:model.provider,modelID:model.id,requestID,sample}},true);
        }, update: inference => {
        if (!instance || instance.closed || instance.invalidating || !instance.busy()) return;
        instance.status = { type: 'busy', inference: { ...inference, ...(instance.session.isCompacting ? { task: 'compaction' as const } : {}) } };
        deps.journal.append(record.directory, record.id, { type: 'session.status', properties: { sessionID: record.id, status: instance.status } }, true);
      }, ...(deps.modelSlots ? { slots: deps.modelSlots, ...(deps.modelSlotKey ? { slotKey: deps.modelSlotKey } : {}) } : {}) },
      ...(model ? { model } : {}),
      ...(record.model?.variant && isThinkingLevel(record.model.variant) ? { thinking: record.model.variant } : {}),
    });
    const worker = instance = new SessionWorker(record.id, record.directory, opened.session, deps, opened.runtime, () => resources.preparePrompt?.() ?? Promise.resolve());
    worker.runtimeProfiles=resources.harnessProfiles;
    try {
      worker.applyCompaction(deps.settings().compaction ?? { enabled: true });
      worker.extensionErrors = opened.extensionErrors;
      worker.commands = worker.commandActions();
      opened.runtime.setBeforeSessionInvalidate(() => {
        worker.invalidating = true;
        worker.unsubscribe?.(); worker.unsubscribe = undefined;
        worker.surface?.dispose(); worker.surface = undefined;
      });
      opened.runtime.setRebindSession(async session => {
        worker.session = session;
        await worker.bind(deps.catalog.get(record.id) ?? record);
        worker.invalidating = false;
      });
      await worker.bind(record, ready);
      // Settings may have changed while the SDK/UI was opening, before the
      // registry published this worker to live settings subscribers.
      worker.applyCompaction(deps.settings().compaction ?? { enabled: true });
      worker.initializing = false;
      for (const error of opened.extensionErrors)
        deps.journal.append(record.directory, record.id, { type: "extension.error", properties: { sessionID: record.id, path: error.path, event: "load", error: error.error.slice(0, 500) } });
      if (opened.modelFallback)
        deps.journal.append(record.directory, record.id, { type: "extension.notify", properties: { sessionID: record.id, level: "warning", message: opened.modelFallback } });
      return worker;
    } catch (error) {
      await worker.close("quit").catch(() => undefined);
      throw error;
    }
  }

  private async createSurface(record: SessionRecord): Promise<SessionUi> {
    if (!this.commands) throw new Error("Команды UI ещё не привязаны.");
    const surface = await SessionUi.create(record, this.deps.agentDir, this.deps.ui, this.deps.journal,
      this.commands, () => {
        const model = this.session.model;
        if (!model) throw new Error("Сначала выберите модель для отправки из редактора.");
        return { providerID: model.provider, modelID: model.id, variant: this.session.thinkingLevel };
      }, () => this.deps.modelRuntime.getProviders().length, this.session.resourceLoader.getThemes().themes);
    if (this.closed) { surface.dispose(); throw new Error("Worker закрыт во время подключения интерфейса."); }
    return surface;
  }
  private async bind(record: SessionRecord, ready?: (worker: SessionWorker) => void): Promise<void> {
    this.assertOpen();
    this.surface = await this.createSurface(record);
    this.attach();
    ready?.(this);
    const file = this.session.sessionFile;
    const model = this.session.model;
    this.deps.catalog.update(this.id, { ...(file ? { sessionFile: file } : {}),
      ...(model ? { model: { providerID: model.provider, modelID: model.id, variant: this.session.thinkingLevel } } : {}), touch: false });
    const onError = (path: string, event: string, error: string) => this.deps.journal.append(this.directory, this.id,
      { type: "extension.error", properties: { sessionID: this.id, path, event, error: error.slice(0, 500) } });
    const lifecycle = { abortHandler: () => this.abort(), shutdownHandler: () => { void this.close("quit"); },
      onError: (error: { extensionPath: string; event: string; error: string }) => { onError(error.extensionPath, error.event, error.error); } };
    await bindSessionUi(this.session, createUiBridge({ sessionID: this.id, directory: this.directory }, this.deps.interactions,
      this.deps.journal, this.diagnostics, () => {
        if (!this.surface) throw new Error("Интерфейс worker закрыт."); return this.surface;
      }, lifecycle), onError,
      { commandContextActions: this.commands!, abortHandler: lifecycle.abortHandler, shutdownHandler: lifecycle.shutdownHandler });
    this.assertOpen(); this.refreshTranscript();
  }
  ui(): SessionUi { this.assertOpen(); if (!this.surface) throw new Error("Интерфейс сессии переподключается."); return this.surface; }
  private commandActions(): SdkCommandActions {
    const replace = async (action: () => Promise<{ cancelled: boolean }>) => {
      this.assertOpen(); this.operationEpoch++;
      this.uiCommands++;
      try {
      let result: { cancelled: boolean };
      try { result = await action(); }
      catch (error) {
        if (this.invalidating) await this.close("quit").catch(() => undefined);
        throw error;
      }
      this.assertOpen();
      this.deps.journal.append(this.directory, this.id, { type: "session.history", properties: { sessionID: this.id, reason: "replace" } });
      return result;
      } finally { this.uiCommands--; }
    };
    return {
      waitForIdle: () => this.session.waitForIdle(),
      newSession: options => replace(() => this.runtime.newSession(options)),
      fork: (entryId, options) => replace(() => this.runtime.fork(entryId, options)),
      switchSession: (file, options) => replace(() => this.runtime.switchSession(
        ownedSessionFile(file, this.deps.sessionDir(this.directory, this.id)), { ...options, cwdOverride: this.directory })),
      navigateTree: async (entryId, options) => {
        this.assertOpen(); this.uiCommands++;
        try { const result = await this.session.navigateTree(entryId, options);
        if (result.editorText !== undefined) this.ui().host.editor.api.setEditorText(result.editorText);
        this.refreshTranscript(); return result;
        } finally { this.uiCommands--; }
      },
      reload: async () => {
        this.assertOpen(); this.uiCommands++;
        try { await this.session.waitForIdle(); this.assertOpen();
        await this.session.reload({ beforeSessionStart: async () => {
          this.surface?.dispose(); this.surface = undefined;
          const record = this.deps.catalog.get(this.id); if (!record) throw new Error("Сессия удалена.");
          this.surface = await this.createSurface(record);
        } });
        this.assertOpen(); this.refreshTranscript();
        } finally { this.uiCommands--; }
      },
    };
  }
  private refreshTranscript(): void {
    if (!this.surface) return;
    const lines = this.tail(20).flatMap(message => message.parts.flatMap(part =>
      part.type === "text" && part.text ? [part.text] : part.type === "tool" ? [`${part.tool}: ${part.state?.status ?? "pending"}`] : []));
    this.surface?.updateTranscript(lines);
  }

  private attach(): void {
    this.unsubscribe?.();
    const session = this.session;
    const seen = new Set(session.sessionManager.getEntries().map(entry => entry.id));
    const translator = new StreamTranslator(this.id, {
      onUserEntry: (entryId, _timestamp, message) => {
        if (message.role !== "user") return;
        const text = typeof message.content === "string" ? message.content : message.content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n");
        const pending = this.correlations.find(item => !item.entry && item.text === text);
        if (pending) pending.entry = entryId;
      },
      onToolStart: (callId, tool) => this.deps.tools.started(this.id, callId, tool, this.activeCommand),
      onToolEnd: (callId, isError) => this.deps.tools.ended(this.id, callId, isError),
    });
    this.streamView = translator;
    const publish = (out: Parameters<EventJournal["append"]>[2], transient = false) => {
      if (out.type === "session.status") this.status = out.properties.status as SessionStatusDTO;
      if (out.type === "session.idle") this.status = { type: "idle" };
      this.deps.journal.append(this.directory, this.id, out, transient);
    };
    const reconcile = () => {
      if (this.closed || this.session !== session) return;
      let changed = false;
      for (const entry of session.sessionManager.getEntries()) {
        if (seen.has(entry.id)) continue;
        seen.add(entry.id); changed = true;
        for (const out of translator.appended(entry)) publish(out);
      }
      if (!changed) return;
      const file = session.sessionFile;
      // Confirming a save only needs the newest entries. Re-reading the whole
      // transcript made large chats fail ("history is too large") and burned CPU
      // on every append; the same ids are provable from a bounded tail scan.
      if (file && this.correlations.some(item => item.entry) && fs.existsSync(file)) {
        // Force the SDK's already-written bytes before committing their identity
        // to the FULL-synchronous command ledger; never write a parallel JSONL.
        syncOwnedFile(file);
        const wanted = new Set(this.correlations.flatMap(item => (item.entry ? [item.entry] : [])));
        let ids = confirmEntries(file, wanted);
        // A transcript whose tail does not carry them (unusually large entry)
        // falls back to the exhaustive, strictly validated read exactly once.
        if (ids.size !== wanted.size) {
          ids = new Set(openReadableSessionReader(file).all().map(entry => entry.id));
        }
        for (let index = this.correlations.length - 1; index >= 0; index--) {
          const pending = this.correlations[index];
          if (pending.entry && ids.has(pending.entry)) { this.deps.ledger.recordEntry(pending.command, pending.entry); this.correlations.splice(index, 1); }
        }
      }
      this.refreshTranscript();
    };
    const transcriptError = (error: unknown, command: string | null) => {
      // A late microtask must not poison a later command on the same session.
      if (command !== this.activeCommand || this.closed) return;
      const message = `Не удалось подтвердить сохранение истории: ${error instanceof Error ? error.message : String(error)}`;
      if (command && !this.transcriptFailure) this.transcriptFailure = { command, error: message };
      publish({ type: "session.error", properties: { sessionID: this.id, error: { name: "TranscriptSyncError", message } } });
    };
    this.unsubscribe = session.subscribe(event => {
      this.lastActivity = Date.now();
      // All providers expose SDK deltas, even when their HTTP protocol has no
      // prefill extension. Never leave "waiting for server" under a streaming
      // answer; known NInfer metadata and these phases share the same request.
      if (event.type === 'message_update' && this.status.type === 'busy' && this.status.inference) {
        const type = event.assistantMessageEvent.type;
        const phase = type === 'thinking_delta' ? 'reasoning' : type === 'text_delta' || type === 'toolcall_delta' ? 'answer' : null;
        const previous = this.status.inference;
        if (phase && phase !== previous.phase && !(previous.phase === 'answer' && phase === 'reasoning')) {
          this.status = { type: 'busy', inference: { ...previous, phase } };
          this.deps.journal.append(this.directory, this.id, { type: 'session.status', properties: { sessionID: this.id, status: this.status } }, true);
        }
      }
      if (event.type === "message_start" && event.message.role === "user") {
        const user = event.message;
        const text = typeof user.content === "string" ? user.content : user.content.flatMap(block => block.type === "text" ? [block.text] : []).join("\n");
        const match = this.correlations.find(item => item.text === text && (!item.entry || item.command === this.activeCommand));
        if(match?.clarification){this.task?.clarify(match.clarification,this.finishGoal);delete match.clarification;}
        this.dictatedMessage = match?.dictated ? { text, timestamp: user.timestamp } : undefined;
      }
      // A denied tool may never enter extension tool_result. The SDK still
      // publishes its terminal error message; do not recover on a promise.
      if(this.task && ((event.type==='tool_execution_end' && event.isError) ||
        (event.type==='message_end' && event.message.role==='toolResult' && event.message.isError))) this.task.pauseRecovery=true;
      if (this.runFacts) observeRun(this.runFacts, event);
      if(this.watch && this.activeCommand && !this.session.isCompacting && !this.stopRequested && !this.closed && !this.invalidating){
        const reason=this.watch.observe(event);
        if(reason || event.type==='message_end' || event.type==='auto_retry_start')this.publishGeneration();
        if(reason)void this.abort(reason).catch(()=>{});
      }
      if (event.type === "agent_start") { this.sdkStarted = true; this.task?.save(this.finishGoal); this.surface?.setRunning(true); }
      if (event.type === "agent_settled") {
        try { reconcile(); }
        catch (error) { transcriptError(error, this.activeCommand); }
        finally {
          try { this.surface?.setRunning(false); }
          finally { this.settled?.(); }
        }
      }
      for (const out of translator.translate(event)) {
        // The SDK can settle more than once within an Enki command. The
        // command publishes idle after any recovery and its final outcome.
        if (out.type === "session.idle" && this.activeCommand) continue;
        const transient = out.type === 'session.decode' || out.type === "message.part.delta" || out.type === "session.sdk_queue"
          || (out.type === "message.part.updated" && (out.properties.part as { type?: string; state?: { status?: string } } | undefined)?.type === "reasoning")
          || event.type === "tool_execution_update";
        publish(out, transient);
      }
      if (event.type === "entry_appended") seen.add(event.entry.id);
      if (event.type === "message_end" || event.type === "entry_appended" || event.type === "compaction_end") {
        // SDK persists message_end after listeners return. The microtask observes
        // the real appended entries, rather than pretending the SDK emitted them.
        const command = this.activeCommand;
        queueMicrotask(() => {
          try { reconcile(); }
          catch (error) { transcriptError(error, command); }
        });
      }
    });
  }

  busy(): boolean {
    return this.initializing || this.preparing || this.uiCommands > 0 || this.run !== null || this.session.isStreaming || this.session.isCompacting;
  }
  isClosed(): boolean { return this.closed; }
  uiActivity(): number { return this.surface?.activity() ?? 0; }

  idle(): boolean {
    return !this.busy() && this.uiActivity() === 0 && !this.deps.interactions.hasPending(this.id);
  }

  streaming(): boolean {
    return this.session.isStreaming;
  }

  applyCompaction(settings: NonNullable<SettingsSpec['compaction']>): void {
    if (!this.closed) setSessionCompaction(this.session, settings);
  }

  /** A dispatched SDK turn is in progress (from dispatch until it settles);
   * preparation, model transition and idle waits are not a running turn. */
  turnRunning(): boolean {
    return this.run !== null;
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.chain.catch(() => undefined).then(work);
    this.chain = next;
    return next;
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("Сессия закрывается; команда не выполнена.");
  }

  /** Apply the command's exact model and effort before the SDK sees the prompt. */
  private async select(model: ModelRef, epoch = this.operationEpoch, persist=true, explicitSelection=false): Promise<void> {
    const current = this.session.model;
    if (!model.variant && model.providerID==='local-qwen4' && model.modelID==='qwen4-35b-a3b') model={...model,variant:'low'};
    if (!model.variant && model.providerID==='local-glimmer' && model.modelID==='muse-glimmer-1.5-30b-nvfp4') model={...model,variant:'high'};
    if (!model.variant && model.providerID==='local-qwen' && model.modelID==='qwen38-flash-next') model={...model,variant:'medium'};
    if (current?.provider !== model.providerID || current?.id !== model.modelID) {
      const target = findModel(this.deps.modelRuntime, model.providerID, model.modelID);
      if (!target) throw new Error(`Модель ${model.providerID}/${model.modelID} не найдена в каталоге Pi.`);
      await this.session.setModel(target);
      // SDK applies the model before awaiting model_select handlers. Stop may
      // fence the prompt in that await; still project the model actually set.
      const actual = this.session.model;
      if (persist && !this.closed && actual) this.deps.catalog.update(this.id, { model: { providerID: actual.provider, modelID: actual.id, variant: this.session.thinkingLevel }, touch: false });
    }
    this.assertOpen();
    if (epoch !== this.operationEpoch) throw new Error("Подготовка отменена; запрос не отправлен.");
    if (model.variant && isThinkingLevel(model.variant) && this.session.thinkingLevel !== model.variant)
      this.session.setThinkingLevel(model.variant);
    if(persist)this.deps.catalog.update(this.id, { model, touch: false, explicitSelection });
  }

  private sharedTurn?:WorkshopTurn;
  workshopContext(){return this.sharedTurn?.context;}
  workshopAllowed(){return this.sharedTurn?.valid()===true;}
  private async releaseWorkshop(state:string,reply?:string){
    const turn=this.sharedTurn;this.sharedTurn=undefined;
    if(!turn)return;
    try{await turn.finish(state,reply);}catch{
      this.deps.journal.append(this.directory,this.id,{type:'session.error',properties:{sessionID:this.id,error:{name:'WorkshopSync',message:'Hub не подтвердил завершение хода. Блокировка истечёт автоматически; не повторяйте задание.'}}});
    }
  }

  /**
   * Start a turn. Resolves when the SDK accepted (or refused) the prompt in
   * preflight; the turn itself continues asynchronously.
   */
  startPrompt(command: PromptCommand, readiness?: ModelReadiness): Promise<CommandReceipt> {
    return this.serial(async () => {
      this.assertOpen();
      if (this.busy()) return this.deps.ledger.update(command.id, "rejected", { error: "Агент уже выполняет задачу. Поставьте запрос в очередь." })!;
      let input: PromptInput;
      let resumed: FinishGoal | undefined;
      const objective = command.payload.parts.flatMap(part => part.type === 'text' && !part.synthetic ? [goalObjective(part.text)] : []).find(Boolean);
      const epoch = this.operationEpoch;
      this.preparing = true;
      try {
        input = promptInput(command.payload.parts);
        if(this.deps.workshopBroker && this.deps.catalog.get(this.id)?.workshop){
          const task=command.payload.parts.flatMap(p=>p.type==='text'&&!p.synthetic?[p.text]:[]).join('\n');
          this.sharedTurn=await claimWorkshop(this.deps.workshopBroker,this.id,task,()=>{
            void this.abort('Потеряна связь с общей Мастерской. Работа остановлена.').catch(()=>{});
          });
          if(epoch!==this.operationEpoch)throw Error('Подготовка отменена.');
        }
        // Manual, queued and scheduled prompts share this one transition: a
        // smaller target is reached only after the SOURCE model summarized.
        await this.prepareModel(command.payload.model, { epoch, input, readiness, operation: command.id, scheduled:command.payload.source==='schedule' });
        this.assertOpen();
        if (epoch !== this.operationEpoch || this.sharedTurn?.valid()===false) throw Error('Подготовка отменена. Запрос не отправлен.');
        // Delegated turns bypass the desktop composer. Stage only their own
        // text-only request after admission, never the parent or an active turn.
        const handoff=command.payload.source==='queue'&&command.payload.sourceId?.startsWith('handoff-')?command.payload.sourceId:undefined;
        if(this.deps.stageDelegated && (command.id===`local-agent-${this.id}`||handoff)){
          await this.deps.stageDelegated({sessionID:this.id,directory:this.directory,messageID:handoff??command.id,vision:!!this.session.model?.input.includes('image')});
          this.assertOpen();
          if(epoch!==this.operationEpoch)throw Error('Подготовка поручения отменена.');
        }
        resumed = this.deps.goalWakes?.claim(command);
        if (objective && !resumed) this.deps.goalWakes?.cancel(this.id);
      } catch (error) {
        await this.releaseWorkshop('rejected');
        return this.deps.ledger.update(command.id, epoch === this.operationEpoch ? "rejected" : "cancelled", { error: error instanceof Error ? error.message : String(error) })!;
      } finally { this.preparing = false; }
      try {
      // From here a crash means the outcome is uncertain: recorded before the SDK call.
      this.deps.ledger.update(command.id, "dispatching");
      this.activeCommand = command.id;
      const {providerID,modelID}=command.payload.model;
      this.watch=watchedModel(providerID,modelID)?new GenerationWatch(providerID,modelID):undefined;
      this.stopRequested = null;
      this.transcriptFailure = null;
      this.correlations.push({ command: command.id, text: input.text, dictated: input.dictated });
      this.sdkStarted = false;
      this.runFacts = { produced: false, compaction: null, retryError: null };
      this.finishGoal = resumed ?? (objective ? new FinishGoal(Date.now(), objective) : undefined);
      const requestText=command.payload.parts.flatMap(p=>p.type==='text'&&!p.synthetic?[p.text]:[]).join('\n');
      if(this.deps.taskStore && (resumed || !command.payload.source || command.payload.source==='manual')){
        this.task=TaskState.open({...this.deps.taskStore,session:this.id,directory:this.directory},command.id,resumed?.objective??objective??requestText,this.finishGoal);
        const profile=resolveHarness(this.runtimeProfiles?.(),command.payload.model.providerID,command.payload.model.modelID);
        this.task.reviewMode=profile.review;
        const single=command.payload.parts.length===1?command.payload.parts[0]:undefined;
        if(profile.precision&&!this.finishGoal&&single?.type==='text'&&!single.synthetic)this.task.enablePrecision();
        if(objective&&this.task.restored&&this.task.data.goal&&!resumed)this.finishGoal=FinishGoal.restore(this.task.data.goal);
      }
      this.goalModel = this.finishGoal ? command.payload.model : undefined;
      const part = command.payload.parts[0];
      this.workProgress = !this.finishGoal && command.payload.parts.length === 1 && part?.type === 'text' && !part.synthetic
        ? WorkProgress.forRequest(part.text) : undefined;
      const settled = new Promise<void>(resolve => { this.settled = resolve; });
      const run = { preflight: null as boolean | null, failure: null as string | null };
      let resolveAccepted!: (ok: boolean) => void;
      const accepted = new Promise<boolean>((resolve) => { resolveAccepted = resolve; });
      // The SDK reports acceptance before prompt() resolves. A provider that
      // starts streaming without the callback is still running: never report it
      // as refused, so a stall here is treated as accepted, not as "not sent".
      const timer = setTimeout(() => { run.preflight ??= true; resolveAccepted(true); }, PREFLIGHT_MS);
      const submit = (preflightResult: (ok: boolean) => void) => this.session.prompt(input.text, {
        ...(input.images.length ? { images: input.images } : {}), source: "rpc", preflightResult: disposition => {
          // Enki owns the durable queue. With no streamingBehavior the SDK
          // rejects a concurrent prompt instead of silently queueing it.
          if (disposition === "queued") throw new Error("Pi неожиданно поставил запрос во внутреннюю очередь.");
          preflightResult(disposition === "started" || disposition === "handled");
        },
      });
      this.run = (async () => {
        try {
          await submit(ok => { run.preflight ??= ok; resolveAccepted(ok); });
        } catch (error) { run.failure = error instanceof Error ? error.message : String(error); }

        const facts = this.runFacts;
        const refusal = run.failure ?? (facts?.last?.stopReason === "error" ? facts.last.errorMessage : undefined);
        try {
          // Provider rejections normally arrive as the terminal assistant
          // result. Restart only the initial dispatch, before there is any
          // answer, tool activity, correction, or failed transcript write.
          if (refusal && isOversizedRequest(refusal) && run.preflight === true && this.sdkStarted
              && facts && !facts.produced && !this.steeringCommands.size && !this.session.pendingMessageCount
              && !this.stopRequested && !this.closed && !this.transcriptFailure) {
            this.resetContextForOversizedRequest();
            this.runFacts = { produced: false, compaction: null, retryError: null };
            this.status = { type: "waiting", message: "Запрос превышал лимит провайдера. Контекст сброшен, история сохранена." };
            this.deps.journal.append(this.directory, this.id, { type: "session.status", properties: { sessionID: this.id, status: this.status } }, true);
            run.failure = null;
            await submit(ok => {
              if (ok && (this.stopRequested || this.closed)) throw new Error("Повтор отменён.");
            });
          }

          // A goal owns its continuation budget at the SDK settle boundary.
          // Only ordinary turns may use the separate empty-answer recovery.
          if (!this.finishGoal && !run.failure && !this.stopRequested && !this.closed && this.runFacts && needsContinuation(this.runFacts, false)) {
            this.status = { type: "waiting", message: "Модель ответила без текста — прошу продолжить" };
            this.deps.journal.append(this.directory, this.id, { type: "session.status", properties: { sessionID: this.id, status: this.status } }, true);
            const facts = this.runFacts;
            facts.produced = false; facts.last = undefined;
            await this.session.prompt(CONTINUE_AFTER_EMPTY, { source: "rpc" });
          }
        } catch (error) {
          run.failure = error instanceof Error ? error.message : String(error);
        }
        if (this.sdkStarted) await settled;
        resolveAccepted(run.preflight === true);
      })().finally(() => {
        clearTimeout(timer);
        return this.finishRun(command.id, run.preflight === true, run.failure);
      });
      const ok = await accepted;
      if (ok) {
        this.deps.catalog.touch(this.id);
        this.deps.ledger.update(command.id, "running");
      } else await this.run.catch(() => undefined);
      return this.deps.ledger.get(command.id)!;
      } catch(error){
        if(!this.run)await this.releaseWorkshop('failed');
        throw error;
      }
    });
  }

  private async finishRun(commandId: string, accepted: boolean, failure: string | null): Promise<void> {
    this.dictatedMessage = undefined;
    const goal = this.finishGoal, model = this.goalModel;
    this.goalModel = undefined;
    const goalError = goal?.error ?? this.workProgress?.error;
    this.workProgress = undefined;
    this.finishGoal = undefined;
    // The SDK may have answered while its persisted identity could not be
    // confirmed. Settle and release the turn, but never call it completed or
    // replay it. Steering without a confirmed entry retains its uncertain state.
    if (this.transcriptFailure?.command === commandId) failure ??= this.transcriptFailure.error;
    this.transcriptFailure = null;
    this.settled = undefined;
    this.publishGeneration();this.watch=undefined;
    this.activeCommand = null;
    const facts = this.runFacts ?? { produced: false, compaction: null, retryError: null };
    this.runFacts = null;
    // THIS run's own last assistant (never an older command's; see RunFacts).
    const assistant = facts.last;
    // An explicit Stop of THIS run (its exact command id) is a cancellation even
    // when the SDK closes the turn with stopReason "error"/an abort exception
    // (e.g. Stop while a question or tool waits). The marker never outlives the
    // run, so a retry or the next turn keeps its genuine failures.
    const stop = this.stopRequested?.command === commandId ? this.stopRequested : null;
    this.stopRequested = null;
    // An intentional close detaches the event subscription first, so the facts
    // end at the close: a provider error/length stop seen BEFORE it is genuine
    // and keeps its failure; anything else (e.g. the stale toolUse of a tool
    // still running) was ended by Enki itself, not by the model or tool policy.
    const genuine = stop?.cause === "close" && (assistant?.stopReason === "error" || assistant?.stopReason === "length");
    let outcome: RunOutcome = !accepted
      ? { commandId, state: "failed", error: failure ?? "Pi отклонил запрос до выполнения.", reason: "refused" }
      : genuine ? runOutcome(commandId, facts, this.sdkStarted)
      : stop && (failure || !assistant || assistant.stopReason !== "stop")
        ? { commandId, state: "cancelled", error: stop.text ?? (stop.cause === "close" ? CLOSED_RUN_TEXT : "Ответ остановлен."), reason: "stopped" }
      : failure ? { commandId, state: "failed", error: failure, reason: "error" }
      : goalError ? { commandId, state: 'failed', error: goalError, reason: 'goal_incomplete' }
      : runOutcome(commandId, facts, this.sdkStarted);
    if (outcome.state === 'completed' && !stop && !this.closed && goal?.wait && model) {
      try {
        if (!this.deps.goalWakes) throw new Error('Планировщик недоступен.');
        this.deps.goalWakes.park(this.id, this.directory, model, goal);
        outcome = { ...outcome, reason: 'goal_waiting' };
      } catch (error) {
        outcome = { commandId, state: 'failed', reason: 'goal_incomplete', error: `Не удалось сохранить ожидание цели: ${String(error)}` };
      }
    }
    const task=this.task;this.task=undefined;
    let verification:string|undefined;
    let evidence:ReturnType<TaskState['verify']>['details']|undefined;
    if(task&&accepted){
      try {
        const check=task.verify();
        const reply=assistant?.content.filter(p=>p.type==='text').map(p=>p.text).join('').trim()??'';
        const mismatch=task.mismatch(reply);
        if(mismatch)check.summary=['Ответ не соответствует запрошенному формату.',check.summary].filter(Boolean).join(' ');
        const review=task.reviewReason??task.review();
        verification=[review,check.summary].filter(Boolean).join(' ').slice(0,420)||undefined;
        evidence=check.details;
        const claimsSuccess=assistant?.content.some(p=>p.type==='text'&&/(?:^|\s)(?:готово|выполнено|исправлено|все тесты прошли|тесты прошли|успешно собран)(?:[.!\s,]|$)/iu.test(p.text));
        if(outcome.state==='completed'&&!stop&&!goal?.wait&&(mismatch||(check.warnings.length&&!check.readOnly&&(goal||claimsSuccess||check.enforce)))){
          outcome={commandId,state:'failed',reason:'verification',error:`Результат не подтверждён. ${check.summary}`};
        }
        task.data.status=outcome.state==='completed'&&!goal?.wait?'done':outcome.reason??outcome.state;
        task.save(goal);
      } catch {verification='Не удалось сохранить проверку результата.';}
    }
    if(this.sharedTurn){
      const reply=assistant?.stopReason==='stop'?assistant.content.flatMap(p=>p.type==='text'?[p.text]:[]).join(''):'';
      await this.releaseWorkshop(outcome.reason==='goal_waiting'?'waiting':outcome.state,reply);
    }
    this.run=null;
    // Refused in preflight = provably not executed; anything after acceptance keeps its real outcome.
    this.deps.ledger.update(commandId, accepted ? outcome.state : "rejected", { error: outcome.error });
    // Durable per-run outcome for automation/diagnostics (delivery ≠ success).
    if (accepted && !this.closed) this.deps.journal.append(this.directory, this.id, { type: "session.outcome", properties: {
      sessionID: this.id, commandID: commandId, state: outcome.state, reason: outcome.reason ?? null, error: outcome.error,
      ...(verification?{verification,evidence}:{}), ...(assistant?.stopReason ? { finish: assistant.stopReason } : {}) } });
    for (const id of this.steeringCommands) {
      const receipt = this.deps.ledger.get(id);
      if (receipt?.state !== "running" && receipt?.state !== "dispatching") continue;
      this.deps.ledger.update(id, receipt.entryId ? outcome.state : "uncertain", {
        error: receipt.entryId ? outcome.error : "Не удалось сопоставить уточнение с сохранённой историей. Повторной отправки не было.",
      });
    }
    this.steeringCommands.clear();
    for (let index = this.correlations.length - 1; index >= 0; index--) {
      if (this.correlations[index].command === commandId || this.deps.ledger.get(this.correlations[index].command)?.state !== "running") this.correlations.splice(index, 1);
    }
    this.status = { type: "idle" };
    if (this.sdkStarted && !this.closed)
      this.deps.journal.append(this.directory, this.id, { type: "session.idle", properties: { sessionID: this.id } });
    this.surface?.setRunning(false);
    this.deps.catalog.touch(this.id);
    this.deps.onSettled(this.id, outcome);
  }

  /** Correction for a running turn, delivered at the next model/tool boundary. */
  steer(command: PromptCommand): Promise<CommandReceipt> {
    const turn=this.activeCommand;
    return this.serial(async () => {
      this.assertOpen();
      if (!turn||turn!==this.activeCommand||this.stopRequested||!this.session.isStreaming) return this.deps.ledger.update(command.id, "rejected", { error: "Агент уже завершил работу; отправьте обычный запрос." })!;
      let input: PromptInput;
      try { input = promptInput(command.payload.parts); }
      catch (error) { return this.deps.ledger.update(command.id, "rejected", { error: error instanceof Error ? error.message : String(error) })!; }
      this.deps.ledger.update(command.id, "dispatching");
      try {
        const text = steeringText(this.id, input.text);
        this.correlations.push({ command: command.id, text, dictated: input.dictated, clarification: input.text, steerParts: command.payload.parts });
        await this.session.steer(text, input.images.length ? input.images : undefined);
        this.steeringCommands.add(command.id);
      } catch (error) {
        const index = this.correlations.findIndex(item => item.command === command.id);
        if (index >= 0) this.correlations.splice(index, 1);
        return this.deps.ledger.update(command.id, "rejected", { error: error instanceof Error ? error.message : String(error) })!;
      }
      // The steering message becomes a durable user entry when delivered; the
      // translator then records its entry id on this receipt.
      return this.deps.ledger.update(command.id, "running")!;
    });
  }

  // SDK queue snapshots contain only text. Consume each pending correlation
  // once in FIFO order: image-only corrections often have identical captions.
  private pendingInputs(texts: readonly string[]) {
    const pending = this.correlations.filter(c => !c.entry && c.steerParts && this.steeringCommands.has(c.command));
    return texts.map(text => {
      const index = pending.findIndex(c => c.text === text);
      const match = index < 0 ? undefined : pending.splice(index, 1)[0];
      return { text, command: match?.command, parts: match?.steerParts };
    });
  }

  /** Cancel a correction that the agent has not taken yet. The SDK keeps its
   * pending steers as texts, so the queue is drained and the rest re-queued —
   * nothing else is dropped and no input is replayed. */
  async cancelSteer(commandId: string): Promise<CommandReceipt> {
    return this.serial(async () => {
      this.assertOpen();
      const receipt = this.deps.ledger.get(commandId);
      if (!receipt || receipt.kind !== "steer") throw new Error("Это не уточнение.");
      if (receipt.entryId) throw new Error("Уточнение уже передано агенту; отменить нельзя.");
      if (receipt.state !== "accepted" && receipt.state !== "dispatching" && receipt.state !== "running")
        throw new Error("Уточнение уже завершено.");
      const pending = this.pendingInputs(this.session.getSteeringMessages() ?? []);
      if (!pending.some(item => item.command === commandId)) throw new Error("Агент уже взял уточнение в работу; отменить нельзя.");
      const { followUp } = this.session.clearQueue();
      for (const item of pending) if (item.command !== commandId) {
        const images = item.parts && promptInput(item.parts).images;
        await this.session.steer(item.text, images?.length ? images : undefined);
      }
      for (const value of followUp) await this.session.followUp(value);
      this.steeringCommands.delete(commandId);
      const index = this.correlations.findIndex(item => item.command === commandId);
      if (index >= 0) this.correlations.splice(index, 1);
      // Only the correction settled. Its command.updated also refreshes the
      // queue; session.outcome belongs exclusively to the underlying run.
      return this.deps.ledger.update(commandId, "cancelled", { error: "Уточнение отменено до передачи агенту." })!;
    });
  }

  /** Resend an unconfirmed correction: a new steer while the turn is running,
   * otherwise an ordinary prompt. The old receipt is closed by the caller. */
  async resendCorrection(commandId: string, parts: PromptPart[], model: ModelRef): Promise<CommandReceipt> {
    const id = `${commandId}:retry:${Date.now().toString(36)}`;
    const payload = { parts, model } as PromptCommand["payload"];
    return this.session.isStreaming
      ? this.steer({ id, kind: "steer", sessionID: this.id, directory: this.directory, payload })
      : this.startPrompt({ id, kind: "prompt", sessionID: this.id, directory: this.directory, payload });
  }

  /** Close a correction whose delivery was never confirmed: the text stays in
   * the durable receipt, the chat stops showing it as a pending step. */
  closeCorrection(commandId: string): CommandReceipt {
    const receipt = this.deps.ledger.get(commandId);
    if (!receipt || receipt.kind !== "steer") throw new Error("Это не уточнение.");
    if (receipt.state !== "uncertain" && receipt.state !== "cancelled" && receipt.state !== "rejected")
      throw new Error("Это уточнение ещё выполняется.");
    return this.deps.ledger.update(commandId, "cancelled", { error: receipt.error ?? "Закрыто пользователем." })!;
  }

  /** Stop: undelivered corrections are handed back, pending approvals denied.
   * `reason` (e.g. a lost Hub reservation) becomes the truthful receipt text. */
  async abort(reason?: string): Promise<void> {
    this.operationEpoch++;
    this.resourceAbort.abort(); this.resourceAbort = new AbortController();
    this.abortNote = reason ? { epoch: this.operationEpoch, text: reason } : null;
    // Bound to the exact active run; a settled turn or a later retry is unaffected.
    if (this.activeCommand) this.stopRequested = { command: this.activeCommand, cause: "stop", text: reason ?? null };
    // A source summary or manual compaction is paid inference too: cancel it
    // (the SDK's separate abortCompaction) before waiting for the agent.
    if (this.session.isCompacting) this.session.abortCompaction();
    const cleared = this.session.clearQueue();
    const inputs = [...this.pendingInputs(cleared.steering).map(item => item.parts ?? item.text), ...cleared.followUp]
      .filter(value => typeof value !== 'string' || value.trim());
    let restoreError: unknown;
    try { if (inputs.length) this.deps.onUndelivered(this.id, this.directory, inputs); }
    catch (error) { restoreError = error; } // Storage failure must not prevent Stop.
    this.deps.interactions.cancelSession(this.id);
    for (const receipt of this.deps.ledger.open(this.id))
      if (!receipt.entryId && receipt.kind === "steer") {
        this.deps.ledger.update(receipt.id, "cancelled", { error: "Уточнение не доставлено: задача остановлена." });
        this.steeringCommands.delete(receipt.id);
      }
    await this.session.abort();
    if (this.session.isCompacting) this.session.abortCompaction();
    if (restoreError) throw restoreError;
  }

  resetContext(signal: AbortSignal): Promise<void> {
    return this.serial(async () => {
      this.assertOpen();
      signal.throwIfAborted();
      if (!this.idle()) throw new Error('Дождитесь завершения работы агента.');
      const manager = this.session.sessionManager;
      if (!manager.getLeafId()) throw new Error('Контекст уже пуст.');
      manager.appendCompaction(RESET_NOTICE, null, this.usage()?.tokens ?? 0, { context_reset: true });
      this.session.agent.state.messages = manager.buildSessionContext().messages;
    });
  }

  compact(customInstructions?: string): Promise<{ tokensBefore: number; tokensAfter: number | null; summary: string }> {
    return this.serial(async () => {
      this.assertOpen();
      if (this.busy()) throw new Error("Сначала остановите ответ перед сжатием контекста.");
      const result = await this.session.compact(customInstructions);
      return { tokensBefore: result.tokensBefore, tokensAfter: result.estimatedTokensAfter ?? null, summary: result.summary };
    });
  }

  /**
   * Enki's own branch copy (edit/handoff) is still an SDK fork for this
   * session's extensions: they receive `session_before_fork` and any of them
   * may cancel it before anything is written.
   */
  allowsFork(entryId: string, position: "before" | "at"): Promise<boolean> {
    return this.serial(async () => {
      this.assertOpen();
      if (this.busy()) throw new Error("Сначала остановите ответ.");
      const result = await this.session.extensionRunner.emit({ type: "session_before_fork", entryId, position });
      this.assertOpen();
      return result?.cancel !== true;
    });
  }

  /** Provider refresh can replace the endpoint without changing either ID. */
  endpointChanged(): boolean {
    const active = this.session.model;
    if (!active) return false;
    const latest = findModel(this.deps.modelRuntime, active.provider, active.id);
    return !!latest && latest.baseUrl !== active.baseUrl;
  }

  /** The model the SDK actually uses now (manual compaction runs on it). */
  currentModel(): ModelRef | null {
    const model = this.session.model;
    return model ? { providerID: model.provider, modelID: model.id } : null;
  }

  /** Explicit model choice: same fit-before-switch transition as a prompt, without a turn. */
  setModel(model: ModelRef, readiness?: ModelReadiness, operation: string | null = null): Promise<TransitionResult> {
    return this.serial(async () => {
      this.assertOpen();
      if (this.busy()) throw new Error("Нельзя менять модель во время работы. Сначала остановите ответ.");
      const epoch = this.operationEpoch; this.preparing = true;
      try { return await this.prepareModel(model, { epoch, readiness, operation }); } finally { this.preparing = false; }
    });
  }

  /**
   * Explicit transfer to another model with an optional caller budget, which
   * can only LOWER the target's own limit. Same path as prompts and setModel.
   */
  transition(target: ModelRef, budget?: number, readiness?: ModelReadiness, operation: string | null = null, resetContext = false): Promise<TransitionResult> {
    return this.serial(async () => {
      this.assertOpen();
      if (this.busy()) throw new Error("Дождитесь завершения текущей работы перед переносом контекста в меньшую модель.");
      const epoch = this.operationEpoch; this.preparing = true;
      try { return await this.prepareModel(target, { epoch, budget, readiness, operation, resetContext }); } finally { this.preparing = false; }
    });
  }

  private contextEstimate(compacted: boolean, target?: SdkModel): SessionContextEstimate {
    try { return estimateSessionContext(this.session, target); }
    catch (error) {
      throw new ContextTransitionError("estimate_unavailable", `${error instanceof Error ? error.message : String(error)} История сохранена, модель не переключена.`, ["retry", "new_session_handoff"], compacted);
    }
  }

  private transitionProgress(operation: string | null, phase: ContextTransitionPhase, source: ModelRef | null, target: ModelRef,
    extra: Record<string, unknown>, turnFollows: boolean): void {
    if (this.closed) return;
    this.deps.journal.append(this.directory, this.id, { type: "session.context_transition",
      properties: { sessionID: this.id, operation, phase, source, target: { providerID: target.providerID, modelID: target.modelID }, ...extra } });
    const message = PHASE_TEXT[phase];
    if (message) {
      this.status = { type: "waiting", message };
      this.deps.journal.append(this.directory, this.id, { type: "session.status", properties: { sessionID: this.id, status: this.status } });
    } else if (phase !== "ready" || !turnFollows) {
      this.status = { type: "idle" };
      this.deps.journal.append(this.directory, this.id, { type: "session.idle", properties: { sessionID: this.id } });
    }
  }

  /**
   * The ONE model-transition authority (prompt, queue, timer, model.set,
   * model.transition). Public SDK order: when the current context plus the
   * pending prompt does not fit the target, the CURRENT SDK model summarizes
   * via session.compact() while still selected; only a verified, bounded
   * result lets session.setModel() switch residency. Unknown usage is never
   * "fits": the next request is estimated from SDK messages/system/tools.
   * Every await is fenced by the operation epoch (Stop/close); nothing is
   * replayed and the original transcript is never truncated or deleted.
   */
  private async prepareModel(target: ModelRef, options: { epoch: number; scheduled?:boolean; budget?: number; input?: PromptInput; readiness?: ModelReadiness; operation: string | null; resetContext?: boolean }): Promise<TransitionResult> {
    const { epoch, readiness, operation } = options;
    const result: TransitionResult = { compacted: false, tokensBefore: null, tokensAfter: null, limit: null };
    const fenced = () => {
      this.assertOpen();
      if (epoch === this.operationEpoch) return;
      const note = this.abortNote?.epoch === this.operationEpoch ? `${this.abortNote.text} ` : "";
      throw new ContextTransitionError("cancelled", `${note}Подготовка отменена; модель не переключена, запрос не отправлен.`, [], result.compacted);
    };
    const original = { providerID: target.providerID, modelID: target.modelID };
    const levels=target.providerID==='local-qwen4'&&target.modelID==='qwen4-35b-a3b'?['off','low','high','xhigh']:
      target.providerID==='local-glimmer'&&target.modelID==='muse-glimmer-1.5-30b-nvfp4'?['low','medium','high','xhigh']:
      target.providerID==='local-qwen'&&target.modelID==='qwen38-flash-next'?['low','medium','xhigh']:null;
    if(levels&&target.variant&&!levels.includes(target.variant))throw new ContextTransitionError('variant_unavailable','Выберите доступный уровень рассуждения для этой модели. Запрос не отправлен.');
    // A detached browser startup can register tools AFTER before_agent_start
    // captured the system prompt. The first turn then has an old preamble,
    // the next a new one: the entire KV prefix is lost. Finish discovery here,
    // before both budgeting and the SDK's prompt snapshot, without delaying
    // read-only metadata or keeping idle workers/processes alive indefinitely.
    const stop = AbortSignal.any([this.resourceAbort.signal, AbortSignal.timeout(PREFLIGHT_MS)]);
    await new Promise<void>((resolve, reject) => {
      const cancelled = () => reject(new Error('Подготовка инструментов отменена или превысила время ожидания. Запрос модели не отправлен.'));
      if (stop.aborted) { cancelled(); return; }
      stop.addEventListener('abort', cancelled, { once: true });
      this.prepareResources().then(resolve, reject).finally(() => stop.removeEventListener('abort', cancelled));
    });
    fenced();
    let targetModel = findModel(this.deps.modelRuntime, target.providerID, target.modelID);
    if (!targetModel && readiness?.resolve) {
      let canonical: ModelRef;
      try { canonical = await readiness.resolve(target, candidate => !!findModel(this.deps.modelRuntime, candidate.providerID, candidate.modelID)); }
      catch (error) {
        fenced();
        throw new ContextTransitionError("model_not_found", `Модель ${target.providerID}/${target.modelID} недоступна. ${error instanceof Error ? error.message : String(error)}`, ["retry", "larger_model"]);
      }
      fenced();
      target = { providerID: canonical.providerID, modelID: canonical.modelID, ...(target.variant !== undefined ? { variant: target.variant } : {}) };
      targetModel = findModel(this.deps.modelRuntime, target.providerID, target.modelID);
    }
    if (!targetModel) throw new ContextTransitionError("model_not_found", `Модель ${target.providerID}/${target.modelID} не найдена в каталоге Pi.`);
    if ((original.providerID !== target.providerID || original.modelID !== target.modelID) && target.variant
      && (!isThinkingLevel(target.variant) || (target.variant !== "off" && !targetModel.reasoning)))
      throw new ContextTransitionError("variant_unavailable", `Режим «${target.variant}» недоступен для эквивалентной модели ${target.providerID}/${target.modelID}. Выберите поддерживаемый режим; запрос не отправлен.`);
    const source = this.session.model;
    const sourceRef = source ? { providerID: source.provider, modelID: source.id } : null;
    const switching = !source || source.provider !== target.providerID || source.id !== target.modelID;
    const turnFollows = options.input !== undefined;
    // A same-model prompt is fitted too, and becomes a visible transition only
    // when it cannot be sent as is (compaction or an actionable refusal).
    let visible = switching;
    const progress = (phase: ContextTransitionPhase, extra: Record<string, unknown> = {}) => {
      if (visible) this.transitionProgress(operation, phase, sourceRef, target, extra, turnFollows);
    };
    try {
      // EVERY prompt is fitted (also on an unchanged model with SDK
      // auto-compaction disabled); a pure model switch is fitted as before.
      if (switching || turnFollows) await this.fitTarget(target, targetModel, source, sourceRef, options, result, progress, fenced, () => { visible = true; });
      progress("target_model");
      await readiness?.target?.(target); fenced();
      await this.select(target, epoch, !options.scheduled, !turnFollows);
      if(!turnFollows) this.deps.taskStore?.db.run('DELETE FROM meta WHERE key=?',`schedule-choice:${this.id}`);
      if (original.providerID !== target.providerID || original.modelID !== target.modelID) {
        this.deps.journal.append(this.directory, this.id, { type: "session.model_migrated", properties: {
          sessionID: this.id, ...(options.scheduled?{scheduled:true}:{}), from: original, to: { providerID: target.providerID, modelID: target.modelID },
        } });
      }
      progress("ready", { compacted: result.compacted, tokensAfter: result.tokensAfter, limit: result.limit });
      return result;
    } catch (error) {
      const cancelled = this.closed || epoch !== this.operationEpoch;
      const typed = error instanceof ContextTransitionError ? error : null;
      progress(cancelled ? "cancelled" : "failed", { compacted: result.compacted, code: cancelled ? "cancelled" : typed?.code ?? "error",
        recovery: typed?.recovery ?? [], error: (error instanceof Error ? error.message : String(error)).slice(0, 500) });
      throw error;
    }
  }

  /** Verify (and if needed, make) the context fit the target BEFORE any switch. */
  private async fitTarget(target: ModelRef, targetModel: SdkModel, source: SdkModel | undefined, sourceRef: ModelRef | null,
    options: { budget?: number; input?: PromptInput; readiness?: ModelReadiness; resetContext?: boolean }, result: TransitionResult,
    progress: (phase: ContextTransitionPhase, extra?: Record<string, unknown>) => void, fenced: () => void,
    reveal: () => void = () => {}): Promise<void> {
    const budget = targetBudget(targetModel, options.budget);
    const incoming = promptTokens(options.input);
    result.limit = budget.limit;
    const before = this.contextEstimate(false, targetModel);
    result.tokensBefore = before.tokens; result.tokensAfter = before.tokens;
    const fits = before.tokens + incoming <= budget.limit;
    if (!fits) reveal();
    progress("planning", { tokens: before.tokens, incoming, limit: budget.limit, window: budget.window, outputReserve: budget.outputReserve, usageKnown: before.usage !== null,
      system: before.system, tools: before.tools });
    if (fits) return;
    const name = `${target.providerID}/${target.modelID}`;
    // System prompt + active tool schemas + the NEW prompt can never shrink by
    // compacting old history: refuse before any source or target inference.
    // The prompt is not sent and not consumed; nothing is compacted or switched.
    const irreducible = before.system + before.tools + incoming;
    if (irreducible > budget.limit)
      throw new ContextTransitionError("prompt_too_large", `Новый запрос вместе с системными инструкциями и инструментами (≈${irreducible} токенов) не помещается в модель ${name} (${budget.limit} токенов). Сжатие истории этого не исправит: сократите запрос или вложения либо выберите модель с большим контекстом. Запрос не отправлен, история сохранена.`, ["shorten_prompt", "larger_model"]);
    // Explicit user reset: NO summarization inference at all (works even when
    // the source model is dead or the history exceeds its own window). The old
    // history stays in the chat file and on screen; it only leaves the model
    // context via a real SDK compaction entry with a self keep-marker, so
    // nothing before it is replayed. Then the ordinary fit gate re-checks.
    if (options.resetContext) {
      this.applyContextReset(targetModel, name, before.tokens, incoming, budget.limit, result, progress, fenced);
      return;
    }
    if (!source || !sourceRef)
      throw new ContextTransitionError("source_model_missing", `История не помещается в ${name}, а текущая модель для сжатия не определена. История сохранена, модель не переключена.`, ["larger_model", "new_session_handoff", "reset_context"]);
    // The summary request itself must fit the SOURCE window; never feed the
    // whole old history to a model that cannot hold it.
    if ((before.usage ?? before.estimate) > source.contextWindow) {
      // The history is larger than the window of the model that would summarise
      // it, so no summary can ever be produced. Refusing here left a large chat
      // permanently unusable ("запрос не отправлен"); the honest recovery is the
      // context reset: the transcript stays on screen and on disk, the model
      // simply stops receiving it.
      this.applyContextReset(targetModel, name, before.tokens, incoming, budget.limit, result, progress, fenced);
      result.autoReset = true;
      return;
    }
    progress("summary_model", { model: sourceRef });
    // A quota/auth/unreachable source model cannot summarize at all; a huge
    // summary call would only repeat the same provider verdict. The tiny probe
    // is advisory: `unknown` (no saved access, unsupported API, timeout) keeps
    // the normal attempt, and a compact() failure is classified the same way.
    const summarySignal = this.resourceAbort.signal;
    let problem = availabilityProblem(await probeModelAvailability(this.deps.modelRuntime, source,
      AbortSignal.any([summarySignal, AbortSignal.timeout(SUMMARY_PROBE_MS)])));
    let summaryRef: ModelRef = sourceRef;
    const summarize = async (ref: ModelRef): Promise<Awaited<ReturnType<SdkSession["compact"]>>> => {
      await options.readiness?.summary?.(ref); fenced();
      if (this.session.model?.provider === ref.providerID && this.session.model?.id === ref.modelID) {
        // The lease names the exact model the SDK must use for the summary.
      } else if (ref.providerID === sourceRef.providerID && ref.modelID === sourceRef.modelID) {
        throw new ContextTransitionError("cancelled", "Модель изменилась во время подготовки; переключение не выполнено.");
      } else {
        const next = findModel(this.deps.modelRuntime, ref.providerID, ref.modelID);
        if (!next) throw new ContextTransitionError("model_not_found", `Модель сжатия ${ref.providerID}/${ref.modelID} не найдена в каталоге Pi.`);
        await this.session.setModel(next); fenced();
      }
      progress("summarizing", { model: ref, tokens: before.tokens });
      return compactForTarget(this.session, targetModel, budget.limit - irreducible);
    };
    let compaction: Awaited<ReturnType<SdkSession["compact"]>> | undefined;
    if (!problem) {
      try { compaction = await summarize(sourceRef); }
      catch (error) {
        fenced();
        if (error instanceof ContextTransitionError) throw error;
        problem = summaryTruncated(error) ? 'исчерпан лимит ответа при сжатии; неполная выжимка не принята'
          : availabilityProblem(classifyModelFailure(error));
        if (!problem)
          throw new ContextTransitionError("compaction_failed", `Текущая модель ${sourceRef.providerID}/${sourceRef.modelID} не смогла сжать историю: ${summaryError(error instanceof Error ? error.message : String(error))}. История сохранена, модель не переключена; повторите, сбросьте контекст или начните новый чат с ограниченной передачей.`, ["retry", "larger_model", "new_session_handoff", "reset_context"]);
      }
    }
    if (!compaction) {
      const neededTokens = before.usage ?? before.estimate;
      const cause = problem ?? "модель не смогла выполнить запрос";
      // The source model cannot take the work (quota/auth/dead server): offer
      // the nearest OTHER provider's model that can hold the whole context,
      // with explicit user consent. Stop closes the question via summarySignal.
      const candidates = pickCompactionAlternatives(catalogSnapshot(this.deps.modelRuntime), sourceRef, neededTokens);
      const candidate = candidates[0];
      const sourceName = `${sourceRef.providerID}/${sourceRef.modelID}`;
      if (!candidate)
        throw new ContextTransitionError("compaction_failed", `Модель ${sourceName} не может сжать историю: ${cause}. Настроенной модели другого провайдера с контекстом не меньше ${neededTokens + 4096} токенов не найдено. История сохранена, модель не переключена.`, ["larger_model", "new_session_handoff", "reset_context"]);
      const choice = await this.askFallbackAction(candidate, sourceName, cause, name, summarySignal);
      if (choice === "reset") {
        // The user chose the free path in the chat question itself: no
        // summarization anywhere, reset the model context and switch.
        this.applyContextReset(targetModel, name, before.tokens, incoming, budget.limit, result, progress, fenced);
        return;
      }
      if (!choice) {
        fenced();
        throw new ContextTransitionError("compaction_failed", `Переключение не выполнено: сжатие истории моделью ${candidate.name} отклонено. ${sourceName}: ${cause}. История сохранена, текущая модель осталась.`, ["retry", "larger_model", "new_session_handoff", "reset_context"]);
      }
      fenced();
      summaryRef = { providerID: candidate.providerID, modelID: candidate.modelID };
      progress("summary_model", { model: summaryRef, fallback: true });
      try { compaction = await summarize(summaryRef); }
      catch (error) {
        fenced();
        await this.restoreResidency(sourceRef);
        if (error instanceof ContextTransitionError) throw error;
        throw new ContextTransitionError("compaction_failed", `Модель ${candidate.name} тоже не смогла сжать историю: ${summaryError(error instanceof Error ? error.message : String(error))}. История сохранена, модель не переключена.`, ["retry", "larger_model", "new_session_handoff", "reset_context"]);
      }
    }
    const restoreOffSource = async () => {
      if (summaryRef.providerID !== sourceRef.providerID || summaryRef.modelID !== sourceRef.modelID) await this.restoreResidency(sourceRef);
    };
    result.compacted = true;
    fenced();
    if (!compaction.summary.trim()) {
      await restoreOffSource();
      throw new ContextTransitionError("compaction_failed", "Сжатие не вернуло выжимку; модель не переключена. История сохранена.", ["retry", "new_session_handoff", "reset_context"], true);
    }
    progress("verifying", { model: summaryRef });
    // SDK usage is null right after compaction; the bounded message estimate
    // (and the SDK's own estimate, whichever is larger) decides the fit.
    const after = this.contextEstimate(true, targetModel);
    const reported = compaction.estimatedTokensAfter;
    const tokensAfter = Math.max(after.tokens, typeof reported === "number" && Number.isFinite(reported) ? reported : 0);
    result.tokensAfter = tokensAfter;
    if (tokensAfter + incoming > budget.limit) {
      await restoreOffSource();
      throw new ContextTransitionError("does_not_fit", `После сжатия история всё ещё не помещается в выбранную модель ${name} (≈${tokensAfter + incoming} из ${budget.limit} токенов); переключение не выполнено. История сохранена.`, ["larger_model", "new_session_handoff", "reset_context"], true);
    }
  }

  /** Transition reset: a real SDK compaction entry with a
   * self keep-marker and NO model inference. The full transcript stays in
   * the chat file and on screen; nothing of it is replayed to the model.
   * The fresh context is re-checked against the target before it is selected. */
  private applyContextReset(targetModel: SdkModel, name: string, tokensBefore: number, incoming: number, limit: number,
    result: TransitionResult, progress: (phase: ContextTransitionPhase, extra?: Record<string, unknown>) => void, fenced: () => void): void {
    const leafId = this.session.sessionManager.getLeafId();
    if (leafId) {
      this.session.sessionManager.appendCompaction(
        `Контекст сброшен по запросу пользователя перед переходом в ${name}. Прежняя история осталась в чате, но больше не передаётся модели; суммаризация не выполнялась.`,
        null, tokensBefore, { context_reset: true });
      // Mirror the SDK's own compaction commit so the next prompt starts
      // from the compacted context immediately.
      this.session.agent.state.messages = this.session.sessionManager.buildSessionContext().messages;
      fenced();
    }
    result.compacted = true;
    const after = this.contextEstimate(true, targetModel);
    result.tokensAfter = after.tokens;
    progress("verifying", { reset: true, tokens: after.tokens, limit });
    if (after.tokens + incoming > limit)
      throw new ContextTransitionError("does_not_fit", `Даже после сброса контекста запрос не помещается в ${name} (≈${after.tokens + incoming} из ${limit} токенов): системные инструкции и активные инструменты занимают слишком много. Модель не переключена.`, ["larger_model"], true);
  }

  /** Consent gate when the current model cannot summarize: the user chooses
   * paid fallback compaction, the free context reset, or nothing. */
  private async askFallbackAction(candidate: AlternativeCandidate, sourceName: string, problem: string,
    targetName: string, signal: AbortSignal): Promise<"compact" | "reset" | null> {
    const answer = await this.deps.interactions.askQuestion({
      sessionID: this.id, directory: this.directory, signal,
      questions: [{
        question: `Модель ${sourceName} не может сжать историю перед переходом в ${targetName}: ${problem}. Выберите: «Сжать и продолжить» — историю сожмёт ${candidate.name} (контекст ${candidate.contextWindow} токенов) от другого провайдера, полная история останется в чате; «Сбросить контекст и продолжить» — без обращения к моделям: прежняя история останется в чате, но перестанет передаваться новой модели; «Отменить переход» — ничего не меняется.`,
        header: "Переход в меньшую модель",
        options: [{ label: "Сжать и продолжить" }, { label: "Сбросить контекст и продолжить" }, { label: "Отменить переход" }],
        custom: false,
      }],
    });
    const value = "answers" in answer ? answer.answers[0]?.[0] : undefined;
    if (value === "Сжать и продолжить") return "compact";
    if (value === "Сбросить контекст и продолжить") return "reset";
    return null;
  }

  /** Best-effort return of SDK residency to the original model after a failed
   * fallback summary; the transcript itself is untouched either way. */
  private async restoreResidency(ref: ModelRef): Promise<void> {
    try {
      const model = findModel(this.deps.modelRuntime, ref.providerID, ref.modelID);
      if (model && (this.session.model?.provider !== ref.providerID || this.session.model?.id !== ref.modelID)) await this.session.setModel(model);
    } catch { /* residency is informational here; history and queue stay intact */ }
  }

  history(): MessageDTO[] {
    const file = this.sessionFile();
    if (file && (fs.statSync(file, {throwIfNoEntry:false})?.size ?? 0) >= ROTATE_BYTES)
      return entriesToMessages(this.id, openReadableSessionReader(file).branch());
    return entriesToMessages(this.id, sessionReaderOf(this.session).branch());
  }

  /** A page of history(): only the page's live entries are cloned and converted. */
  historyPage(limit: number, before?: string): { messages: MessageDTO[]; before?: string } {
    return entriesPage(this.id, this.session.sessionManager.getBranch(), limit, before, (slice) => structuredClone(slice));
  }

  /** The last `count` messages, for the plugin UI transcript. */
  private tail(count: number): MessageDTO[] {
    return this.historyPage(count).messages;
  }

  sessionFile(): string | undefined {
    return this.session.sessionFile;
  }

  usage(): { tokens: number | null; contextWindow: number } | null {
    const usage = contextUsage(this.session);
    return usage ? { tokens: usage.tokens, contextWindow: usage.contextWindow } : null;
  }

  /** Drop the model context for the next attempt without touching the transcript:
   * the chat keeps every message, the model simply stops receiving them. */
  private resetContextForOversizedRequest(): void {
    const manager = this.session.sessionManager;
    const before = this.contextEstimate(true);
    manager.appendCompaction(
      "Контекст сброшен: запрос превышал допустимый размер у провайдера модели. История осталась в чате, но больше не отправляется модели.",
      null, before.tokens, { context_reset: true });
    this.session.agent.state.messages = manager.buildSessionContext().messages;
  }

  rename(title: string): void {
    this.session.setSessionName(title);
  }

  /** Close for eviction or shutdown; extensions receive session_shutdown first. */
  close(_reason: "quit" | "reload"): Promise<void> {
    if (this.closePromise) return this.closePromise;
    // Bind the intentional close to the exact active run BEFORE events are
    // detached; an earlier explicit Stop of that run keeps its own reason.
    if (this.activeCommand && this.stopRequested?.command !== this.activeCommand)
      this.stopRequested = { command: this.activeCommand, cause: "close", text: null };
    this.closed = true; this.operationEpoch++;
    this.resourceAbort.abort();
    this.deps.interactions.cancelSession(this.id);
    this.surface?.beginShutdown();
    this.unsubscribe?.(); this.unsubscribe = undefined;
    this.closePromise = (async () => {
      let failure: unknown;
      try {
        // AgentSessionRuntime.dispose() emits shutdown/disposes listeners, but
        // does not abort an active agent. Settle it first while SDK persistence
        // listeners are still alive, then emit the one shutdown event.
        this.session.abortCompaction();
        await this.session.abort();
        await this.runtime.dispose();
      }
      catch (error) { failure = error; }
      finally { this.settled?.(); this.surface?.dispose(); this.surface = undefined; }
      await this.run;
      if (failure !== undefined) throw failure;
    })();
    return this.closePromise;
  }
}
