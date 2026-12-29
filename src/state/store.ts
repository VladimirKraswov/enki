import { recoveryText, requestModelTransition, transitionText, type ContextTransitionProgress, type TransitionRecovery } from "./modelTransition";
import {parseStats,type PerformanceStats,type GenerationSample} from './performance';
import {McpNotices} from '../capabilities/notices';
import { isMcpStartupNotice } from '../capabilities/recovery';
import type { RuntimeServerStatus } from '../capabilities/registry';
import { prepareWorkshop, resolveWorkshop, isWorkshopSession, type WorkshopRecord } from "../workshop/workspace";
import { StreamNotifications, selectedSnapshot, shallowEqual } from "./notifications";
import { ledgerAuthority, NotDispatched, operationJournal, type Operation } from "../operations/journal";
import { PromptQueueController } from "./promptQueue";
import { acknowledged, blobToDataUrl, installationId, pruneQueues, queueCutoverItems, unaddressableQueueItems } from "./cutover";
import { errText } from "./errors";
import { SubmissionLifecycle, type Submission } from "./submission";
import { noteFolderDenial } from '../permissions/projectAccess';
import { projectErrorText } from "../api/projectError";
import type { MessagePart, Project } from '../api/types';
import { initialState } from './initial';
import type { AppState, UiState } from './types';
export type { AppState, UiState, ConnectionState, ConnectionPhase } from './types';
import {taskFailure} from '../diagnostics/incidents';
import { chooseModel, legacyModelChoice, parseModelId, type ModelChoice } from './modelChoice';
import {invalidateCapabilities} from "../capabilities/integration";
import { isSwitching, modelServices, type ModelService } from "../models/services";
import type { HubModelServices } from "../models/hub";
import { hubModelsState, type HubModelsPrefs } from "../models/catalog";
import { applyCatalog, CatalogBusyAbort, fetchCatalog } from "../hub/modelCatalog";
import { hasActiveSessions } from "./activity";
import { untilAborted } from "../util/abort";
import { configureLocalBrowser, invalidateBrowserSetup, browserSetupSnapshot, openSessionBrowser } from "../browser/integration";
import { browserTaskKey, browserEfforts, browserDefaultEffort } from "../browser/task";
import { browserEnabled, browserNodeProgram } from "../browser/preferences";
import { reconcileOpenCodeImport } from "../agent/runtime/migration";
import { migrateDirectoryPrefs } from "./directoryMigration";
import { isLocalComputer } from "./computer";
import { isNative } from "../native/platform";
import { attachmentParts, stageArchive, type ArchiveStager } from '../attachments/archive';
import { applyAppearance, normalizeAppearance, type Appearance } from "./appearance";
import { validRemote, type RemoteHost } from "../native/hosts";
import { contextUsage } from "./context";
import { reportTransportFailure } from "../hub/transportDiagnostics";
import { accessRules, accessMode, type AccessMode } from "./access";
import { newMessageId, type QueuedPrompt } from "./queue";
import type { AsrSettings } from "../voice/asr";
import { appendDictationRange, setDraftOrigin, trackDraftEdits } from "../voice/draftOrigin";
import type { TypingPrefs } from "./prefs";
import { attachmentDrafts, attachmentScope, type DraftAttachment } from "../attachments/drafts";
import { prepareAttachments } from "../attachments/prepare";
import { seeingAlternativeNote } from "../models/vision";
import { stageImagePromptContext, imagePromptParts } from '../images/context';
import { pathIsWithin } from "../util/paths";
import { DEFAULT_HELPER_ENDPOINT } from "../attachments/helper";
// Central application store: connection lifecycle, project/session selection,
// chat state driven by the pure stream reducer, and command actions.
// Designed to be testable: Tauri is only touched through theme/window niceties.

import { useMemo, useSyncExternalStore } from "react";
import { ApiError, ConnectionError } from "../api/http";
import type { AgentBackend } from "../agent/backend";
import { connectRuntime, workspaceKey as runtimeWorkspaceKey, type RuntimeTarget } from "../agent/registry";
import type { RuntimeBackend } from "../agent/runtime/backend";
import type { CutoverReceiptDTO, RuntimeClient, RuntimeSettingsDTO } from "../agent/runtime/client";
import type { PromptPart } from "../../src-tauri/resources/agent/src/protocol";
import { onTokenRotated, relayBroker } from "../agent/runtime/connection";
import { activePluginUi } from "../agent/runtime/pluginUi/active";
import { waitForMcpServer } from "../capabilities/connection";
import { taskScheduler } from "../schedules/tasks";
import { AgentDialogs, applySnapshot, routeRuntimeEvent, type RuntimeSyncHost } from "./runtimeSync";
import { RUNTIME_AGENT_ID } from "../agent/runtime/ids";
import {
  DEFAULT_ENGINE,
  engineForDirectory,
  engineForSession,
  modelScope,
  type EngineId,
} from "./engines";
import { playSoundSource, resolveEventSound, type SoundEvent } from "../native/sound";
import { activeStatusIds, emptySidebarList, emptyRecentList, mergeSidebarSessions } from "./sidebar";
import type {
  ModelInfo,
  PermissionRequest,
  PromptRequest,
  ProviderInfo,
  QuestionRequest,
  ServerEvent,
  Session,
  SessionStatus,
} from "../api/types";
import {
  applyHistory,
  emptyChatRoot,
  emptySessionChat,
  pendingForSession,
  prependHistory,
  reduceEvent,
  reconcileHistoryEvents,
  type ChatRootState,
} from "./chatReducer";
import { HistoryJournal } from "./historyJournal";
import {
  DEFAULT_PREFS,
  adoptSnapshot,
  flushPrefs,
  draftKey,
  legacyLocalSnapshotKey,
  loadPrefs,
  savePrefs,
  switchEndpointPrefs,
  type Prefs,
} from "./prefs";

import { transcriptVictims } from "./transcriptRetention";
export { RETAINED_TRANSCRIPTS, RETAINED_STREAM_SLOTS } from "./transcriptRetention";
/** Chats whose last shared-MCP status is kept (the open chat reports again on use). */
export const MCP_STATUS_LIMIT = 64;

/** How long a pre-dispatch refusal stays visible in its chat before it must be handled. */
const NOT_SENT_WINDOW_MS = 14 * 24 * 3600 * 1000;
/** After this age a refusal is history, not a live notice: it resurfaces after
 * every restart otherwise, long after the person retried or moved on. */
const NOT_SENT_STALE_MS = 15 * 60_000;
const EMPTY_MCP_STATUSES: RuntimeServerStatus[] = [];

/** Runtime compaction settings → the context meter's thresholds. */
function compactionOf(settings: RuntimeSettingsDTO): AppState["compaction"] {
  const c = settings.compaction;
  const thresholds=settings.harnessProfiles?.filter(p=>p.threshold!==undefined).map(({providerID,modelID,threshold})=>({providerID,modelID,threshold}));
  return { auto: c.enabled, ...(thresholds?.length?{thresholds}:{}), ...(c.triggerRatio !== undefined ? { triggerRatio: c.triggerRatio } : {}), ...(c.reserveTokens !== undefined ? { reserved: c.reserveTokens } : {}),
    ...(c.keepRecentTokens !== undefined ? { preserve_recent_tokens: c.keepRecentTokens } : {}) };
}

class Store {
  state: AppState = initialState(typeof localStorage !== "undefined" ? loadPrefs() : { ...DEFAULT_PREFS });
  /**
   * The Enki Runtime of the active workspace (this computer or one SSH host).
   * Replaced only when the workspace changes, so `backend === this.backend`
   * keeps working as a staleness guard. A disconnected runtime keeps its
   * instance: its requests then fail with a real connection error.
   */
  private runtime: RuntimeBackend | null = null;

  /** The single agent backend. Before the first connection this is an error, not a stand-in. */
  get backend(): RuntimeBackend {
    if (!this.runtime) throw new ConnectionError("Среда выполнения Enki ещё не подключена.");
    return this.runtime;
  }

  /** Typed runtime transport for files, git, PTY, settings, models and migrations. */
  get client(): RuntimeClient {
    return this.backend.client;
  }

  /** For render paths that may run before the first connection: null instead of throwing. */
  maybeBackend(): RuntimeBackend | null {
    return this.runtime;
  }

  /** Every chat — new, imported or continued — runs on the bundled runtime. */
  readonly piInstalled = true;

  // ---------- engine compatibility ----------
  //
  // One executing agent remains. These helpers keep their names for existing
  // callers and all resolve to the runtime; none of them starts a process.

  /** Engine id for a chat: always the runtime. */
  engineIdFor(
    sessionId: string | null = this.state.activeSessionId,
    directory: string | null = this.state.directory,
  ): EngineId {
    return engineForSession(this.state.prefs, sessionId, directory);
  }

  engineIdForDirectory(directory: string | null): EngineId {
    return engineForDirectory(this.state.prefs, directory);
  }

  /** The runtime backend; the id is accepted for existing callers. */
  engine(_id: EngineId = this.engineIdFor()): RuntimeBackend {
    return this.backend;
  }

  /** Backend driving the chat that is open right now. */
  conversation(): RuntimeBackend {
    return this.backend;
  }

  /** Every chat is a runtime (Pi SDK) chat now; imported archives included. */
  isPiSession(_sessionId: string): boolean {
    return true;
  }

  /** A read-only chat imported from an OpenCode database archive. */
  isLegacySession(sessionId: string | null): boolean {
    if (!sessionId) return false;
    const session = this.state.sessions.find(x => x.id === sessionId) ??
      this.state.archivedSessions.find(x => x.id === sessionId);
    return session?.origin?.kind === "opencode";
  }

  /**
   * Engine selection no longer exists: one agent executes everything. A request
   * for another engine (old control bridge, stale UI) is refused visibly.
   */
  setSessionEngine(_sessionId: string | null, engine: EngineId): void {
    if (engine !== RUNTIME_AGENT_ID)
      this.patchUi({ toast: "Выбор движка больше не поддерживается: все чаты выполняет Enki." });
  }

  /** The runtime of the active workspace accepts work only while connected. */
  engineReady(_id: EngineId = this.engineIdFor()): boolean {
    return this.state.connection.phase === "connected";
  }

  /** Engine for a brand-new chat: always the runtime. */
  newChatEngine(): EngineId {
    return DEFAULT_ENGINE;
  }

  /** A request is still valid while its runtime is the active workspace's runtime. */
  private engineStillActive(backend: AgentBackend): boolean {
    return backend === this.runtime;
  }

  /**
   * Explicit continuation of a read-only imported chat. The runtime creates a
   * new Pi SDK session seeded with the mapped archive entries; the archive is
   * never rewritten and no old prompt is replayed. Nothing is sent here.
   */
  private archiveContinuations = new Map<string, Promise<boolean>>();
  isArchiveContinuing(sessionId: string): boolean {
    return this.state.ui.archiveContinuing === `${this.connectionGeneration}:${sessionId}`;
  }
  continueLegacySession(session: Session): Promise<boolean> {
    if (session.origin?.kind !== "opencode") return Promise.resolve(false);
    const gen = this.connectionGeneration, key = `${gen}:${session.id}`;
    const pending = this.archiveContinuations.get(key);
    if (pending) return pending;
    this.patchUi({ archiveContinuing: key, sendError: null });
    const flight = this.prepareArchiveContinuation(session).finally(() => {
      this.archiveContinuations.delete(key);
      if (this.state.ui.archiveContinuing === key)
        this.patchUi({ archiveContinuing: null });
    });
    this.archiveContinuations.set(key, flight);
    return flight;
  }

  private async prepareArchiveContinuation(session: Session): Promise<boolean> {
    if (session.origin?.kind !== "opencode") return false;
    const backend = this.backend, gen = this.connectionGeneration;
    const selection = this.state.activeSessionId, directoryGen = this.directoryGeneration;
    const workspace = this.state.prefs.workspaceKey ?? this.state.prefs.endpoint;
    const stillHere = () => gen === this.connectionGeneration && backend === this.runtime;
    const sameSelection = () => selection === this.state.activeSessionId && directoryGen === this.directoryGeneration;
    try {
      const created = await backend.continueLegacy(session.id, session.directory);
      if (!stillHere()) return false;
      // The SDK owns the idempotent history continuation. Only pending local
      // input changes scope here; no historical or new prompt is executed.
      await attachmentDrafts.move(attachmentScope(workspace, session.directory, session.id),
        attachmentScope(workspace, created.directory, created.id));
      if (!stillHere()) return false;
      this.mutate((x) => ({
        prefs: {
          ...x.prefs,
          ...(() => {
            const drafts = { ...x.prefs.drafts }, from = draftKey(session.id, session.directory), to = draftKey(created.id, created.directory);
            const text = drafts[from] ?? "", existing = drafts[to] ?? "";
            const origins = x.prefs.dictationOrigins;
            let dictationOrigins = origins;
            if (text) {
              const offset = existing && existing !== text ? existing.length + 2 : 0;
              drafts[to] = offset ? `${existing}\n\n${text}` : text;
              if (origins?.[from]) dictationOrigins = setDraftOrigin(setDraftOrigin(origins, from, []), to,
                [...(origins[to] ?? []), ...origins[from].map(([a, b]) => [a + offset, b + offset] as const)]);
            }
            delete drafts[from];
            return { drafts, dictationOrigins };
          })(),
          modelChoice: {
            ...x.prefs.modelChoice,
            ...(x.prefs.modelChoice[`session:${session.id}`] && !x.prefs.modelChoice[`session:${created.id}`]
              ? { [`session:${created.id}`]: x.prefs.modelChoice[`session:${session.id}`] } : {}),
          },
          handoffOrigins: {
            ...x.prefs.handoffOrigins,
            [created.id]: { from: session.id, fromEngine: "opencode", title: session.title, directory: session.directory, omitted: 0 },
          },
        },
        sessions: [created, ...x.sessions.filter((y) => y.id !== created.id)],
      }));
      this.persistPrefs();
      this.rememberActivitySession(created);
      this.updateSidebarSession(created);
      if (sameSelection()) {
        await this.selectSession(created.id);
        if (stillHere() && this.state.activeSessionId === created.id)
          this.patchUi({ sendError: null, toast: "Продолжение открыто. Черновик и вложения перенесены; отправьте запрос, когда будете готовы." });
      }
      return true;
    } catch (e) {
      if (stillHere() && sameSelection()) this.patchUi({ sendError: `Не удалось продолжить чат: ${errText(e)}. Черновик сохранён.` });
      return false;
    }
  }

  /** Former engine handoff: the only remaining continuation is from an archive. */
  continueOnEngine(session: Session, _engine: EngineId): Promise<boolean> {
    if (session.origin?.kind === "opencode") return this.continueLegacySession(session);
    this.patchUi({ toast: "Этот чат уже выполняется в Enki." });
    return Promise.resolve(false);
  }

  /** Where this chat's context came from, for either engine. */
  handoffOrigin(sessionId: string | null): {
    id: string;
    title: string;
    engine: EngineId;
    directory: string;
    omitted: number;
    session: Session | null;
  } | null {
    if (!sessionId) return null;
    const record = this.state.prefs.handoffOrigins?.[sessionId];
    // Former Pi CLI chats recorded their handoff source in app metadata (read-only now).
    const legacy = this.state.prefs.piSessions?.[sessionId]?.handoffFrom;
    const from = record?.from ?? legacy;
    if (!from) return null;
    const session =
      this.state.sessions.find((x) => x.id === from) ??
      this.state.archivedSessions.find((x) => x.id === from) ??
      null;
    return {
      id: from,
      title: record?.title ?? session?.title ?? from,
      engine: record?.fromEngine ?? DEFAULT_ENGINE,
      directory: record?.directory ?? session?.directory ?? "",
      omitted: record?.omitted ?? 0,
      session,
    };
  }

  /**
   * Write the app-owned language-server list the runtime's LSP extension reads.
   * Native command on this computer only; a remote host keeps its own setup.
   */
  async setupPiLsp(): Promise<{ servers: string[]; missing: string[] }> {
    if (this.currentHost() || !isNative()) throw new Error("Языковые серверы настраиваются в Enki на этом компьютере.");
    const { invoke } = await import("@tauri-apps/api/core");
    const paths = this.state.prefs.agent?.lspServerPaths ?? this.state.prefs.pi?.lspServerPaths ?? [];
    const setup = await invoke<{ configPath: string; servers: { id: string; command: string }[]; missing: string[] }>("runtime_setup_lsp", { extraPaths: paths });
    // The runtime switch gates the extension; awaited so the caller reads the real state.
    if (this.runtime) await this.runtime.client.saveSettings({ lspEnabled: true });
    this.mutate((x) => ({ prefs: { ...x.prefs, pi: { ...x.prefs.pi, lspEnabled: true } } }));
    this.persistPrefs();
    return { servers: setup.servers.map((s) => `${s.id} · ${s.command}`), missing: setup.missing };
  }

  /**
   * Managed browser on this computer. The runtime attaches its browser tools to
   * sessions opened after `browserEnabled` changes; open sessions keep theirs.
   */
  configureBrowser(force = false, keepAttachments = false, _backgroundDirectory?: string | null): Promise<unknown> {
    if (force) invalidateBrowserSetup({ keepAttachments });
    const runtime = this.runtime, generation = this.connectionGeneration;
    const enabled = this.state.prefs.browser?.enabled;
    const node = this.state.prefs.browser?.nodeProgram;
    return configureLocalBrowser({
      local: !this.currentHost() && !!runtime,
      preferences: this.state.prefs.browser,
      current: () => generation === this.connectionGeneration && runtime === this.runtime && !this.currentHost()
        && this.state.prefs.browser?.enabled === enabled && this.state.prefs.browser?.nodeProgram === node,
      syncRuntime: async (on) => { if (runtime) await runtime.client.saveSettings({ browserEnabled: on }); },
    });
  }

  private mcpNotices=new McpNotices();
  private readonly mcpStatuses = new Map<string, RuntimeServerStatus[]>();
  private readonly mcpErrors = new Map<string, string>();
  /** Last shared-MCP status reported by this chat's worker (empty until it reports). */
  mcpServerStatuses(sessionId: string | null): RuntimeServerStatus[] {
    return sessionId ? this.mcpStatuses.get(sessionId) ?? EMPTY_MCP_STATUSES : EMPTY_MCP_STATUSES;
  }
  mcpConnectionError(sessionId: string | null): string | null {
    return sessionId ? this.mcpErrors.get(sessionId) ?? null : null;
  }
  /** Reopen only an idle SDK worker via the existing resource lifecycle.
   * No registry edit, new prompt, action replay or server restart. */
  async recoverMcpConnection(sessionId: string, directory: string): Promise<void> {
    const runtime = this.runtime, generation = this.connectionGeneration;
    const current = () => !!runtime && runtime === this.runtime && generation === this.connectionGeneration
      && this.state.activeSessionId === sessionId && this.state.directory === directory;
    const safe = () => current() && !this.isRunning(sessionId) && !this.state.ui.sending;
    if (!safe() || !runtime) throw new Error("Переподключение инструментов возможно после текущего ответа в выбранном чате.");
    const failed = this.mcpServerStatuses(sessionId).filter(s => s.state === "error").map(s => s.id);
    const active = activePluginUi.get();
    if (!active || active.session.client !== runtime.client || active.session.sessionID !== sessionId)
      throw new Error("Дождитесь подключения интерфейса чата и повторите.");
    const view = active.session.getView();
    if (view.phase !== "live" || !view.snapshot) throw new Error("Дождитесь подключения интерфейса чата и повторите.");
    // A UI reload has no historical MCP status snapshot. The same worker's
    // scoped startup notice is also evidence of failed discovery, never of a
    // failed action. Wait for a fresh complete report in that case.
    if (!failed.length && !(view.notices ?? []).some(n => isMcpStartupNotice(n.text))) return;
    if (view.snapshot?.pendingDraft || view.snapshot?.pendingSubmission || view.mode.custom || view.mode.terminalInput)
      throw new Error("Сначала завершите ввод в интерфейсе расширения. Ваш текст сохранён.");
    await active.draft.settle();
    if (!safe() || active !== activePluginUi.get()) throw new Error("Чат или состояние работы изменились; переподключение отложено.");
    if (active.draft.getState().kind !== "synced") throw new Error("Черновик ещё не подтверждён. Дождитесь сохранения текста и повторите.");
    await runtime.client.refreshCapabilities(directory);
    if (!safe() || active !== activePluginUi.get()) return;
    this.mcpStatuses.delete(sessionId); this.mcpErrors.delete(sessionId); this.mutate({});
    // Each waiter subscribes before opening and checks the latest report too.
    let opened = false;
    const waits = (failed.length ? failed : [""]).map(id => waitForMcpServer({ id, current, all: !id,
      report: () => ({ servers: this.mcpServerStatuses(sessionId), error: this.mcpConnectionError(sessionId) }),
      subscribe: check => this.subscribe(check),
      open: () => { if (!opened) { opened = true; active.session.open(); } }, label: "MCP-инструментов" }));
    await Promise.all(waits);
  }
  /** Explicit Connect: open the SAME chat through its existing SDK/UI lifecycle.
   * No model prompt, tool execution, new chat, or interruption of an agent. */
  async connectCurrentMcp(serverId: string, sessionId: string | null, directory: string | null): Promise<RuntimeServerStatus | null> {
    const runtime = this.runtime, generation = this.connectionGeneration;
    if (!runtime || this.currentHost()) throw new Error("Нет подключения к локальному агенту. Сначала восстановите соединение Enki.");
    if (!sessionId || !directory) return null;
    const current = () => this.runtime === runtime && this.connectionGeneration === generation
      && this.state.activeSessionId === sessionId && this.state.directory === directory;
    if (!current()) throw new Error("Выбран другой чат. Повторите подключение в нём.");
    if (this.isRunning(sessionId)) throw new Error("Агент начал работу. Подключите инструменты после завершения текущего ответа.");
    const active = activePluginUi.activate(runtime.client, sessionId, directory, this);
    return waitForMcpServer({ id: serverId, current,
      report: () => ({ servers: this.mcpServerStatuses(sessionId), error: this.mcpConnectionError(sessionId)
        ?? (active.session.getView().phase === "error" ? active.session.getView().detail : null) }),
      subscribe: check => { const stopStore = this.subscribe(check), stopUi = active.session.subscribe(check);
        return () => { stopStore(); stopUi(); }; },
      open: () => active.session.open() });
  }
  /**
   * Shared skills/MCP live in the native registry and are read by the runtime
   * for each new session. After a registry change this re-reads the runtime's
   * pool and announces servers that are not connected.
   */
  async configureSharedTools(directory = this.state.directory, signal?:AbortSignal): Promise<void> {
    invalidateCapabilities();
    if (!directory || !this.runtime) return;
    const runtime = this.runtime, generation = this.connectionGeneration;
    const previous = new Map(this.mcpStatuses);
    const report = await runtime.client.extensions(directory);
    if (signal?.aborted || generation !== this.connectionGeneration || runtime !== this.runtime) return;
    for (const session of report.sessions ?? []) {
      // Live reports received during the HTTP read always win over its snapshot.
      if (session.mcp && this.mcpStatuses.get(session.sessionID) === previous.get(session.sessionID))
        this.runtimeSync.mcp?.(session.sessionID, session.mcp.servers, session.mcp.error);
    }
    const pool = (Array.isArray(report.mcp) ? report.mcp : []) as { key: string; server: string; state: string }[];
    const issues = pool.filter(entry => entry.state === "closed").map(entry => ({ id: entry.key, name: entry.server }));
    const toast = this.mcpNotices.update(JSON.stringify([runtime.workspace, directory]), issues, this.state.ui.toast);
    if (toast !== undefined) this.patchUi({ toast });
  }
  /**
   * After a CONFIRMED shared-registry/skill/capability commit on THIS computer:
   * the local runtime re-reads the scope for new workers, reopens idle ones and
   * marks busy ones pending (no abort, no replay). `directory` null = every
   * folder (a global registry change). Null when not applicable: no runtime,
   * a remote host (it never reads this computer's registry) or a stale answer.
   */
  async capabilitiesCommitted(directory: string | null): Promise<{ reopened: number; pending: number } | null> {
    invalidateCapabilities();
    if (!this.runtime || this.currentHost()) return null;
    const runtime = this.runtime, generation = this.connectionGeneration;
    const active = this.state.activeSessionId;
    if (active && !this.isRunning(active) && (directory === null || directory === this.state.directory)) {
      this.mcpStatuses.delete(active); this.mcpErrors.delete(active); this.mutate({});
    }
    const result = await runtime.client.refreshCapabilities(directory);
    if (generation !== this.connectionGeneration || runtime !== this.runtime) return null;
    const current = this.state.directory;
    if (current && (directory === null || directory === current)) await this.configureSharedTools(current).catch(() => {});
    return result;
  }
  browserTaskActive(): boolean {
    const id = this.state.activeSessionId;
    return !!id && !!this.state.prefs.browserTasks?.[browserTaskKey(this.state.prefs.workspaceKey ?? this.state.prefs.endpoint, this.engineIdFor(), id)];
  }
  effortOptions(): string[] {
    const choice = this.getModelChoice(); if (!choice) return [];
    return browserEfforts(this.modelInfo(choice.providerID, choice.modelID)?.variants);
  }
  setBrowserTask(enabled: boolean): void {
    const id = this.state.activeSessionId, choice = this.getModelChoice();
    if (!id || !choice || this.state.ui.sending || ['busy', 'retry'].includes(this.activityStatus(id)?.type ?? '')) return;
    const key = browserTaskKey(this.state.prefs.workspaceKey ?? this.state.prefs.endpoint, this.engineIdFor(), id);
    const previous = this.state.prefs.browserTasks?.[key];
    if (!!previous === enabled) return;
    const effort = browserDefaultEffort(this.effortOptions(), this.state.prefs.browser?.taskEffort ?? 'low');
    this.mutate(s => { const profiles = { ...s.prefs.browserTasks };
      if (enabled) profiles[key] = { providerID: choice.providerID, modelID: choice.modelID, previousVariant: choice.variant, appliedVariant: effort };
      else delete profiles[key]; return { prefs: { ...s.prefs, browserTasks: profiles } }; });
    if (enabled && effort) this.setModelChoice(choice.providerID, choice.modelID, effort, true);
    else if (!enabled && previous && previous.providerID === choice.providerID && previous.modelID === choice.modelID
      && previous.appliedVariant && choice.variant === previous.appliedVariant) this.setModelChoice(choice.providerID, choice.modelID, previous.previousVariant, true);
    this.persistPrefs();
  }
  private browserTaskFlight: Promise<void> | null = null;
  newBrowserTask(): Promise<void> {
    if (this.browserTaskFlight) return this.browserTaskFlight;
    const flight = this.prepareNewBrowserTask().finally(() => {
      if (this.browserTaskFlight === flight) this.browserTaskFlight = null;
    });
    this.browserTaskFlight = flight;
    return flight;
  }
  private async prepareNewBrowserTask(): Promise<void> {
    if (this.state.ui.sending || this.state.ui.workspacePreparing || !browserEnabled(this.state.prefs) || !isLocalComputer(this.state.prefs.endpoint, !!this.currentHost())) return;
    const selection = this.directoryGeneration, selected = this.state.activeSessionId;
    // Failed setup must not leave an empty chat behind. Concurrent clicks share
    // this preparation instead of creating several browser tasks.
    await this.configureBrowser(browserSetupSnapshot().phase === 'error');
    if (selection !== this.directoryGeneration || selected !== this.state.activeSessionId || browserSetupSnapshot().phase === 'error') return;
    const expected = this.directoryGeneration + 1;
    await this.newSession();
    if (this.directoryGeneration !== expected || this.state.directory !== null) return;
    if (!await this.ensureChatWorkspace()) return;
    const created = await this.createSessionNow('Браузерная задача');
    if (created && this.state.activeSessionId === created.id) {
      const browserGeneration = this.directoryGeneration;
      this.setBrowserTask(true); this.setUi({ settingsOpen: false });
      if (this.state.activeSessionId !== created.id || browserSetupSnapshot().phase === 'error' || !browserEnabled(this.state.prefs)) return;
      try {
        await openSessionBrowser({directory:this.state.directory,engine:this.engineIdFor(),sessionId:created.id},
          () => this.state.activeSessionId === created.id && this.directoryGeneration === browserGeneration,null,browserNodeProgram(this.state.prefs));
        if (this.state.activeSessionId === created.id) this.setUi({ browserOpen: true });
      } catch (error) { if (this.state.activeSessionId === created.id) this.patchUi({ toast: `Браузер: ${errText(error)}` }); }
    }
  }
  setBrowserSettings(patch: Partial<NonNullable<Prefs["browser"]>>): void {
    this.mutate(x => ({ prefs: { ...x.prefs, browser: { ...x.prefs.browser, ...patch } } }));
    this.persistPrefs();
    // Mode is applied by the browser UI to the live daemon. Never restart a
    // connected MCP during an agent task just to persist this preference.
    if (patch.enabled !== undefined || Object.prototype.hasOwnProperty.call(patch, "nodeProgram")) void this.configureBrowser(true);
    else if (patch.mode !== undefined) invalidateBrowserSetup({ keepAttachments: true });
  }

  setPiSettings(patch: Partial<NonNullable<Prefs["pi"]>>): void {
    // Only LSP paths/toggle and the tool-policy hint remain meaningful; nothing is launched.
    this.mutate((x) => ({ prefs: { ...x.prefs, pi: { ...x.prefs.pi, ...patch } } }));
    this.persistPrefs();
    if (patch.toolPolicy && this.runtime)
      void this.runtime.client.saveSettings({ defaultPolicy: patch.toolPolicy === "full" ? "full" : "ask" })
        .catch(error => this.patchUi({ toast: `Не удалось сохранить политику инструментов: ${errText(error)}` }));
    // The LSP switch is a runtime setting: it gates the language servers new workers load.
    if (typeof patch.lspEnabled === "boolean" && this.runtime)
      void this.runtime.client.saveSettings({ lspEnabled: patch.lspEnabled })
        .then(() => this.patchUi({ toast: patch.lspEnabled ? "Языковые серверы включены для новых и переоткрытых чатов." : "Языковые серверы выключены для новых и переоткрытых чатов." }))
        .catch(error => this.patchUi({ toast: `Не удалось сохранить переключатель LSP: ${errText(error)}` }));
  }

  /** Re-read the runtime's model catalogue and health (explicit user action). */
  async refreshPiHealth(): Promise<void> {
    await this.loadRuntimeMetadata();
  }
  async refreshPiInstall(): Promise<void> {
    await this.loadRuntimeMetadata();
  }

  // ---------- runtime-owned interaction state ----------
  private agentDialogs = new AgentDialogs();
  private dialogAnswering = new Set<string>();
  private brokerRelays = new Set<string>();
  private runtimeSync: RuntimeSyncHost = {
    queue: queue => this.promptQueue.apply(queue),
    replaceQueues: (queues, scope) => this.promptQueue.replaceAll(queues, scope),
    dialog: current => {
      if (this.state.ui.agentDialog?.id !== current?.id) this.patchUi({ agentDialog: current });
      else this.mutate({}); // Other entries in the dialog list affect their sidebar rows.
    },
    dialogOpened: ({ id, sessionID, directory }) => {
      if (this.pendingAsks.has(sessionID) || this.agentDialogs.all().some(dialog => dialog.sessionID === sessionID && dialog.id !== id)) return;
      this.announceAttention(sessionID, directory);
    },
    schedule: (sessionID, task, id) => {
      const scheduler = taskScheduler();
      const previous = task?.state === "sent" ? scheduler.snapshot().find(item => item.id === id) : undefined;
      scheduler.observe(task ? { type: "schedule.updated", properties: { sessionID, task } } : { type: "schedule.removed", properties: { sessionID, id } });
      if (previous?.state === "dispatching" && task?.lastAt !== undefined && task.lastAt !== previous.lastAt)
        this.playEventSound("timer");
      this.mutate({});
    },
    mcp: (sessionID, servers, error) => {
      // Most recently reporting chats last; bounded like the other per-chat caches.
      this.mcpStatuses.delete(sessionID); this.mcpStatuses.set(sessionID, servers);
      if (error) this.mcpErrors.set(sessionID, error); else this.mcpErrors.delete(sessionID);
      if (this.mcpStatuses.size > MCP_STATUS_LIMIT) {
        const oldest = this.mcpStatuses.keys().next().value!;
        this.mcpStatuses.delete(oldest); this.mcpErrors.delete(oldest);
      }
      this.mutate({});
    },
    notice: (sessionID, text) => { if (!isMcpStartupNotice(text) && (!sessionID || sessionID === this.state.activeSessionId)) this.patchUi({ toast: text }); },
    broker: request => void this.relayBroker(request),
    contextTransition: progress => {
      if (progress.operation) {
        this.transitionProgress.set(progress.operation, progress);
        if (this.transitionProgress.size > 64) this.transitionProgress.delete(this.transitionProgress.keys().next().value!);
      }
      for (const listener of this.transitionListeners) listener(progress);
    },
    commandRefused: refusal => void this.settlePreDispatchRefusal(refusal),
    // Delivered only from the current runtime's streams (both are generation-fenced).
    settings: settings => {
      this.mutate({ compaction: compactionOf(settings) });
      for (const listener of this.settingsListeners) listener(settings);
    },
  };
  private readonly settingsListeners = new Set<(settings: RuntimeSettingsDTO) => void>();
  /** Settings the runtime saved, from any client. Nothing is re-sent on receipt. */
  onRuntimeSettings(listener: (settings: RuntimeSettingsDTO) => void): () => void {
    this.settingsListeners.add(listener);
    return () => { this.settingsListeners.delete(listener); };
  }
  /** Latest `session.context_transition` per runtime operation (command id). */
  private readonly transitionProgress = new Map<string, ContextTransitionProgress>();
  private readonly transitionListeners = new Set<(progress: ContextTransitionProgress) => void>();

  /** Remote runtimes ask the attached desktop for Hub operations; answered once per id. */
  private async relayBroker(request: { id: string; method: string; params: Record<string, unknown> }): Promise<void> {
    const runtime = this.runtime;
    if (!runtime || this.brokerRelays.has(request.id)) return;
    this.brokerRelays.add(request.id);
    try {
      const value = await relayBroker(request.method, request.params);
      await runtime.client.replyBroker(request.id, { ok: true, value });
    } catch (error) {
      await runtime.client.replyBroker(request.id, { ok: false, error: errText(error) }).catch(() => {});
    } finally {
      if (this.brokerRelays.size > 200) this.brokerRelays.clear();
    }
  }

  /** Runtime snapshot: queues and dialogs that may have changed while the stream was away. */
  async restorePiRuntime(directory: string | null = this.state.directory): Promise<void> {
    const runtime = this.runtime, generation = this.connectionGeneration, dirGeneration = this.directoryGeneration;
    if (!runtime || this.state.connection.phase !== "connected") return;
    const version = directory !== null && directory === this.state.directory ? ++this.interactionSnapshotVersion : null;
    const journal = version === null ? null : new HistoryJournal();
    if (journal) this.historyJournals.add(journal);
    const dialogSnapshot = this.agentDialogs.trackSnapshot();
    try {
      const snapshot = await runtime.client.snapshot(directory);
      if (runtime !== this.runtime || generation !== this.connectionGeneration) return;
      const owns = (id: string) => directory !== null && Object.values(this.state.queues[id]?.items ?? []).some(item => item.directory === directory);
      applySnapshot({ ...snapshot, dialogs: dialogSnapshot.merge(snapshot.dialogs) }, directory, owns, this.runtimeSync, this.agentDialogs);
      // Both interaction kinds are authoritative. A completed answer and newer
      // stream events must never be revived by an earlier in-flight snapshot.
      if (version !== null && version === this.interactionSnapshotVersion && dirGeneration === this.directoryGeneration
          && directory === this.state.directory && journal && !journal.overflowed) {
        const chat = { ...this.state.chat,
          permissions: Array.isArray(snapshot.permissions) ? Object.fromEntries(snapshot.permissions.map(req => [req.id, req])) : { ...this.state.chat.permissions },
          questions: Array.isArray(snapshot.questions) ? Object.fromEntries(snapshot.questions.map(req => [req.id, req])) : { ...this.state.chat.questions } };
        for (const event of journal.events) if (event.type.startsWith("permission.") || event.type.startsWith("question.")) reduceEvent(chat, { ...event, id: undefined });
        this.mutate({ chat });
      }
    } finally {
      dialogSnapshot.release();
      if (journal) this.historyJournals.delete(journal);
    }
  }

  /** Fallback refresh used only while the runtime-wide stream is not open. */
  async refreshPiActivity(): Promise<void> {
    if ((this.state.connection.globalStreamState ?? "idle") === "open") return;
    await this.restorePiRuntime().catch(() => {});
  }
  restartInterface(): void {
    savePrefs(this.state.prefs);
    if (!flushPrefs()) { this.patchUi({toast: "Не удалось сохранить состояние. Перезапуск отменён."}); return; }
    window.location.reload();
  }
  /** Answer the extension dialog that is on screen. Never answered automatically. */
  async answerAgentDialog(answer: { value?: string; confirmed?: boolean; cancelled?: boolean }, expectedId?: string): Promise<void> {
    const dialog = this.state.ui.agentDialog;
    if (!dialog || (expectedId && dialog.id !== expectedId) || this.dialogAnswering.has(dialog.id)) return;
    this.dialogAnswering.add(dialog.id);
    try {
      await this.backend.replyDialog(dialog.id, answer);
      if (this.agentDialogs.remove(dialog.id)) this.runtimeSync.dialog(this.agentDialogs.current());
    } catch (error) {
      this.patchUi({ toast: `Ответ расширению не доставлен: ${errText(error)}` });
      throw error;
    } finally { this.dialogAnswering.delete(dialog.id); }
  }
  /** Former name kept for existing callers; `expected.id` is the runtime dialog id. */
  answerPiDialog(answer: { value?: string; confirmed?: boolean; cancelled?: boolean }, expected?: { key?: string; id: string }): Promise<void> {
    return this.answerAgentDialog(answer, expected?.id);
  }

  private listeners = new Set<() => void>();
  private notifications = new StreamNotifications(() => {for(const listener of this.listeners)listener();});
  private streamAbort: AbortController | null = null;
  private globalAbort: AbortController | null = null;
  private activityDirectories = new Map<string, string>();
  private activitySessions = new Map<string, Session>();
  private activityRevisions = new Map<string, number>();
  private statusObservedAt = new Map<string, number>();
  private activityLookups = new Map<string, Promise<Session | undefined>>();
  private editBranchBusy = false;
  private conversationAtBottom = true;
  private directoryGeneration = 0;
  private selectionGeneration = 0;
  private submissions = new SubmissionLifecycle();
  private saveTimerQueued = false;
  private connectionGeneration = 0;
  private statusSequence = 0;
  private statusVersions = new Map<string, number>();
  private historyGeneration = 0;
  private historyAbort: AbortController | null = null;
  private hostGeneration = 0;
  private workspacePromise: Promise<boolean> | null = null;
  private promptQueue = new PromptQueueController({
    snapshot: () => this.state,
    generation: () => this.selectionGeneration,
    mutate: patch => this.mutate(patch),
    patchUi: patch => this.patchUi(patch),
    getModelChoice: () => this.getModelChoice(),
    getDraft: () => this.getDraft(),
    setDraft: text => this.setDraft(text),
    draftWasDictated: text => this.draftWasDictated(text),
    // The runtime owns dispatch: no local loop, no timers, no replay here.
    backend: () => this.runtime,
    prepareParts: async (files, model, signal) => {
      const info = this.modelInfo(model.providerID, model.modelID);
      if (!info) throw new Error("Выбранная модель больше не доступна.");
      const refs = isNative() && !this.currentHost(), vision = !!info.capabilities?.input?.image;
      const originals = await this.prepareRuntimeAttachments(files, info, this.backend, signal, undefined, refs);
      return { parts: imagePromptParts(originals, vision, refs) as unknown as PromptPart[], originals: originals as unknown as PromptPart[] };
    },
    // Original images of a queued item are staged under its stable id, which the
    // runtime reuses as the command id when it dispatches the item.
    queued: item => {
      const info = this.modelInfo(item.model.providerID, item.model.modelID);
      void stageImagePromptContext({ engine: RUNTIME_AGENT_ID, sessionId: item.sessionID, directory: item.directory, messageId: item.id,
        parts: item.originals as unknown as PromptRequest["parts"], supportsVision: !!info?.capabilities?.input?.image, local: isNative() && !this.currentHost() })
        .catch(error => this.patchUi({ toast: `Изображения запроса в очереди не подготовлены: ${errText(error)}` }));
    },
    beginSending: () => this.beginSending(),
    finishSending: operation => this.finishSending(operation),
  });
  private accessChanging = false;
  private compactLocks = new Set<string>();
  private modelTransitionLocks = new Set<string>();
  private historyJournals = new Set<HistoryJournal>();
  /** Sessions whose authoritative history page was applied (not merely a live slot). */
  private historyLoaded = new Set<string>();
  private sidebarJournals = new Set<Map<string, Session | null>>();
  private sidebarRequests = new Map<string, number>();
  private recentRequest = 0;

  private beginSending(): Submission {
    const operation = this.submissions.begin(this.state.activeSessionId);
    this.patchUi({ sending: true, sendError: null });
    return operation;
  }

  private finishSending(operation: Submission): boolean {
    if (!this.submissions.finish(operation)) return false;
    this.patchUi({ sending: false });
    return true;
  }

  private newDraftModel?: ModelChoice;
  private invalidateSelection(): void {
    this.newDraftModel = undefined;
    this.selectionGeneration++;
    this.historyGeneration++;
    this.historyAbort?.abort();
    this.historyAbort = null;
    if (this.submissions.cancel()) this.patchUi({ sending: false });
  }

  dispose(): void {
    this.notifications.cancel();
    this.invalidateSelection();
    this.connectionGeneration++;
    this.directoryGeneration++;
    this.streamAbort?.abort();
    this.globalAbort?.abort();
    this.tokenWatch?.();
    this.tokenWatch = null;
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  getSnapshot = (): AppState => this.state;

  private mutate(
    patch: Partial<AppState> | ((s: AppState) => Partial<AppState>),
  ): void {
    const p = typeof patch === "function" ? patch(this.state) : patch;
    const previous = this.state.prefs, next = p.prefs;
    if (next && previous.dictationOrigins && next.dictationOrigins === previous.dictationOrigins
        && (next.workspaceKey ?? next.endpoint) === (previous.workspaceKey ?? previous.endpoint) && next.drafts !== previous.drafts) {
      p.prefs = { ...next, dictationOrigins: trackDraftEdits(previous.dictationOrigins, previous.drafts, next.drafts) };
    }
    this.state = { ...this.state, ...p, rev: this.state.rev + 1 };
    // Local model services proxy only for the runtime on this computer.
    if (p.providers) modelServices.setSources(RUNTIME_AGENT_ID, (!this.currentHost() ? p.providers : []).flatMap(provider =>
      Object.values(provider.models).map(model => ({ providerID: provider.id, modelID: model.id,
        remoteID: model.api?.id, baseURL: model.api?.url || provider.options?.baseURL }))));
    if (p.sessions || p.archivedSessions) {
      const managed = new Set(this.state.prefs.projectlessDirectories ?? []);
      const index = new Map(
        (this.state.prefs.projectlessSessions ?? []).map((x) => [x.id, x]),
      );
      for (const x of [...(p.sessions ?? []), ...(p.archivedSessions ?? [])]) {
        if (managed.has(x.directory)) index.set(x.id, x);
      }
      this.state.prefs = {
        ...this.state.prefs,
        projectlessSessions: [...index.values()],
      };
      this.persistPrefs();
    }
    this.notifications.notify();
  }

  private patchUi(patch: Partial<UiState>): void {
    this.mutate((s) => ({ ui: { ...s.ui, ...patch } }));
  }

  persistPrefs(): void {
    if (this.saveTimerQueued) return;
    this.saveTimerQueued = true;
    queueMicrotask(() => {
      this.saveTimerQueued = false;
      savePrefs(this.state.prefs);
    });
  }

  // ---------- connection ----------

  private connectPromise: Promise<boolean> | null = null;

  /** Idempotent: concurrent calls (e.g. React StrictMode double-mount) share one attempt. */
  /**
   * Connects the active workspace's runtime. The argument is the former manual
   * OpenCode URL: it is no longer configurable, so passing one connects the
   * runtime on this computer (never a URL the user typed).
   */
  connect(endpoint?: string): Promise<boolean> {
    if (endpoint) return this.connectLocal();
    if (this.connectPromise) return this.connectPromise;
    const p = this.connectHost(this.state.prefs.activeHost ?? "local");
    this.connectPromise = p;
    void p.finally(() => {
      if (this.connectPromise === p) this.connectPromise = null;
    });
    return p;
  }

  currentHost(): RemoteHost | undefined {
    return this.state.prefs.remoteHosts?.find(
      (h) => h.id === this.state.prefs.activeHost,
    );
  }
  hostLabel(): string {
    return this.currentHost()?.name ?? "Этот компьютер";
  }
  /** The runtime bundled with this app, started (or reused) by the native supervisor. */
  connectLocal(): Promise<boolean> {
    return this.connectHost("local");
  }
  /**
   * Local: the supervised runtime. Remote: the runtime installed on the SSH host
   * over a strict-key tunnel. A remote failure stays a remote failure; there is
   * no fallback to this computer.
   */
  async connectHost(id: string): Promise<boolean> {
    const request = ++this.hostGeneration;
    const host = this.state.prefs.remoteHosts?.find((h) => h.id === id);
    if (id !== "local" && !host) {
      this.patchUi({ toast: "Подключение не найдено." });
      return false;
    }
    this.invalidateSelection();
    this.connectionGeneration++;
    this.directoryGeneration++;
    this.streamAbort?.abort();
    this.globalAbort?.abort();
    this.mutate((s) => ({
      prefs: { ...s.prefs, activeHost: id },
      connection: {
        ...s.connection,
        phase: "connecting",
        startup: undefined,
        error: null,
        streamState: "idle",
      },
      ui: { ...s.ui, sending: false, workspacePreparing: false },
    }));
    this.persistPrefs();
    try {
      const target: RuntimeTarget = host ? { kind: "remote", host } : { kind: "local" };
      const runtime = await connectRuntime(target, value => {
        if (request === this.hostGeneration && target.kind === 'local')
          this.mutate(s => ({ connection: { ...s.connection, startup: value } }));
      });
      if (request !== this.hostGeneration) return false;
      return await this.doConnect(runtime, target);
    } catch (e) {
      if (request === this.hostGeneration)
        this.mutate((s) => ({
          connection: {
            ...s.connection,
            phase: "disconnected",
            error: errText(e),
          },
        }));
      return false;
    }
  }
  saveRemoteHost(host: RemoteHost): void {
    if (!validRemote(host)) throw new Error("Некорректный SSH-адрес или порт.");
    this.mutate((s) => ({
      prefs: {
        ...s.prefs,
        remoteHosts: [
          ...(s.prefs.remoteHosts ?? []).filter((h) => h.id !== host.id),
          host,
        ],
      },
    }));
    this.persistPrefs();
  }
  removeRemoteHost(id: string): void {
    if (id === this.state.prefs.activeHost) return;
    this.mutate((s) => ({
      prefs: {
        ...s.prefs,
        remoteHosts: s.prefs.remoteHosts?.filter((h) => h.id !== id),
      },
    }));
    this.persistPrefs();
  }

  private async doConnect(runtime: RuntimeBackend, target: RuntimeTarget): Promise<boolean> {
    const requested = runtime.endpoint;
    this.invalidateSelection();
    const gen = ++this.connectionGeneration;
    this.patchUi({ handoffSource: null, agentDialog: null });
    this.agentDialogs.clear();
    this.errorSoundAt.clear();
    this.mutate({ projectSessionLists: {}, recentSessionList: emptyRecentList() });
    this.directoryGeneration++;
    this.streamAbort?.abort();
    this.streamAbort = null;
    this.globalAbort?.abort();
    this.globalAbort = null;
    const key = runtimeWorkspaceKey(target);
    const currentKey = this.state.prefs.workspaceKey ?? this.state.prefs.endpoint;
    // Remote at upgrade time → the old local snapshot is still keyed by the old
    // local origin: adopt it under the stable local key (backup kept), never a remote one.
    const legacyLocal = target.kind === "local" && currentKey !== key ? legacyLocalSnapshotKey(this.state.prefs, key) : null;
    if (legacyLocal) this.mutate(s => ({ prefs: adoptSnapshot(s.prefs, legacyLocal, key) }));
    // The former local OpenCode workspace (keyed by its URL) becomes the local
    // runtime workspace in place: folders, drafts and pins are kept.
    const adopt = target.kind === "local" && currentKey !== key && !currentKey.startsWith("ssh:") && !this.state.prefs.endpointState?.[key];
    // A reconnect to the same runtime keeps the loaded state; the new instance
    // still invalidates every request made through the previous one.
    const changed = key !== currentKey || requested !== this.state.connection.endpoint;
    this.runtime = runtime;
    if (changed) {
      const prefs =
        key === currentKey || adopt
          ? { ...this.state.prefs, endpoint: requested, workspaceKey: key }
          : switchEndpointPrefs(this.state.prefs, requested, key);
      if (key !== currentKey && !adopt) {
        this.activityDirectories.clear();
        this.pendingAsks.clear();
        this.closedAsks.clear();
      }
      // Revalidate persisted attention on every connection, including the same runtime.
      this.activitySessions.clear();
      this.activityRevisions.clear();
      this.statusObservedAt.clear();
      this.activityLookups.clear();
      // The transcript cache is emptied below; its LRU bookkeeping goes with it.
      this.historyLoaded.clear();
      this.mcpStatuses.clear();
      this.mcpErrors.clear();
      this.mutate({
        prefs,
        directory: prefs.selectedDirectory,
        activeSessionId: null,
        projects: [],
        sessions: [],
        archivedSessions: [],
        projectSessionLists: {},
        recentSessionList: emptyRecentList(),
        statuses: {},
        activityStatuses: {},
        chat: emptyChatRoot(),
        providers: [],
        connectedProviderIds: [],
        agents: [],
        olderExhausted: {},
        historyCursors: {},
        configModel: null,
        compaction: {},
        configDefaultAgent: null,
        queues: {},
        runtime: null,
      });
      this.patchUi({
        sending: false,
        sendError: null,
        historyError: null,
        vcs: null,
      });
      this.persistPrefs();
    }
    const backend = runtime;
    this.mutate((s) => ({
      connection: {
        ...s.connection,
        phase: "connecting",
        streamState: "idle",
        globalStreamState: "idle",
        statusError: null,
        error: null,
        endpoint: requested,
      },
    }));
    try {
      // The supervisor (local) or `enki-runtime ensure` (SSH) already started the
      // runtime; nothing else is launched here. The contract was checked when the
      // connection was resolved, health confirms the instance actually answers.
      const health = await backend.health();
      if (gen !== this.connectionGeneration) return false;
      if (!health.healthy) throw new Error("Среда выполнения Enki сообщает о неисправности.");
      const moves = await backend.client.migrations();
      if (gen !== this.connectionGeneration) return false;
      if (moves.directoryAliases && Object.keys(moves.directoryAliases).length) {
        const prefs = migrateDirectoryPrefs(this.state.prefs, moves.directoryAliases);
        this.mutate({ prefs, directory: prefs.selectedDirectory });
        this.persistPrefs();
      }
      this.mutate((s) => ({
        connection: {
          ...s.connection,
          phase: "connected",
          version: health.version,
          error: null,
        },
        runtime: { version: health.version, sdk: health.sdk, host: health.host, instance: health.instance, ...(health.hostId ? { hostId: health.hostId } : {}) },
      }));
      this.watchTokenRotation(backend, gen);
      await Promise.all([this.refreshProjects(), this.loadRuntimeMetadata()]);
      if (gen !== this.connectionGeneration) return false;
      if (this.state.directory)
        await this.setDirectory(this.state.directory, { restoreSession: true });
      else await this.setDirectory(null);
      if (gen !== this.connectionGeneration) return false;
      invalidateBrowserSetup();
      void this.configureBrowser();
      this.startGlobalStream(backend, gen);
      void this.reconcileUnreadSessions();
      void this.restorePiRuntime().catch(() => {});
      void this.migrateLegacyQueueState(backend, gen);
      return true;
    } catch (e) {
      if (gen === this.connectionGeneration)
        this.mutate((s) => ({
          connection: {
            ...s.connection,
            phase: "disconnected",
            version: null,
            error: errText(e),
          },
        }));
      return false;
    }
  }

  private tokenWatch: (() => void) | null = null;
  /** A rotated bearer is picked up immediately instead of waiting for a 401. */
  private watchTokenRotation(backend: RuntimeBackend, gen: number): void {
    this.tokenWatch?.();
    this.tokenWatch = null;
    if (this.currentHost()) return; // the SSH tunnel's token is re-resolved on 401
    void onTokenRotated(() => {
      if (backend === this.runtime && gen === this.connectionGeneration) void backend.client.reconnect().catch(() => {});
    }).then(stop => {
      if (backend === this.runtime && gen === this.connectionGeneration) this.tokenWatch = stop; else stop();
    });
  }

  /**
   * Pre-2.0 queues (preferences) and timers (window storage) of THIS workspace
   * → the runtime's durable cutover journal. Complete items (attachments,
   * model/variant, agent, order, uncertain state) are submitted under stable
   * ids; the runtime maps each source chat to a writable runtime chat (an
   * archive only through its verified continuation) or quarantines it
   * visibly. The old copy of an item leaves preferences only after ITS receipt
   * is accepted/resolved. A failure changes nothing and is retried on the next
   * connection with the same ids. Nothing is turned into draft text, sent
   * under an old session id or dispatched here (queues arrive paused).
   */
  private async migrateLegacyQueueState(backend: RuntimeBackend, gen: number): Promise<void> {
    const workspace = this.state.prefs.workspaceKey ?? this.state.prefs.endpoint;
    const current = () => backend === this.runtime && gen === this.connectionGeneration && workspace === (this.state.prefs.workspaceKey ?? this.state.prefs.endpoint);
    let installation: string;
    try { installation = installationId(localStorage); } catch { return; }
    await this.migrateInheritedPolicy(backend, workspace).catch(() => undefined); // retried next connection
    if (!current()) return;
    // Import/map the source history BEFORE queued/timed work is mapped to it.
    await this.importLegacyHistory(backend).catch(error => {
      if (current()) this.patchUi({ toast: `Не удалось открыть сохранённую историю (${errText(error)}). Исходные файлы не изменены; повтор при следующем подключении.` });
    });
    if (!current()) return;
    const legacy = this.state.prefs.queues ?? {};
    if (Object.values(legacy).some(items => items.length)) {
      try {
        const items = await queueCutoverItems(legacy, item => this.legacyAttachmentParts(item));
        const receipts: CutoverReceiptDTO[] = [];
        // Bounded batches (runtime: ≤500 items, 64 MiB body); same ids on every retry.
        for (let start = 0; start < items.length; start += 50)
          receipts.push(...(await backend.client.cutover({ installation, workspace, source: "ui-queue", items: items.slice(start, start + 50) })).receipts);
        if (!current()) return;
        const done = acknowledged(receipts);
        if (done.size) {
          this.mutate(s => ({ prefs: { ...s.prefs, queues: pruneQueues(s.prefs.queues ?? {}, done) } }));
          this.persistPrefs();
        }
        if (unaddressableQueueItems(legacy))
          this.patchUi({ toast: "Некоторые сохранённые запросы очереди повреждены и требуют восстановления. Их копия сохранена в настройках Enki." });
      } catch (error) {
        if (current()) this.patchUi({ toast: `Не удалось восстановить очередь (${errText(error)}). Запросы сохранены; восстановление повторится при следующем подключении.` });
      }
    }
    if (!current()) return;
    try {
      const servers = [workspace, this.state.prefs.endpoint, ...(this.currentHost() ? [] : [this.state.prefs.localWorkspace, this.state.prefs.localEndpoint])]
        .filter((value): value is string => !!value);
      await taskScheduler().migrateLegacy(localStorage, backend, { installation, workspace, servers });
    } catch (error) {
      if (current()) this.patchUi({ toast: `Не удалось восстановить таймеры (${errText(error)}). Они сохранены и не запускались; восстановление повторится при следующем подключении.` });
    }
    if (!current()) return;
    await this.refreshCutoverIssues(backend, installation, workspace);
    if (this.cutoverIssueList.length)
      this.patchUi({ toast: `Некоторые сохранённые запросы и таймеры требуют восстановления (${this.cutoverIssueList.length}). Они сохранены и не отправлялись — см. «Восстановление».` });
  }

  /**
   * Pre-2.0 "full access" was an inherited app-wide tool policy, not a rule on
   * each chat. Carry it into this runtime's default once per workspace, so
   * migrated chats keep full access instead of asking again. Per-chat explicit
   * rules (including exact deny rules) were imported with each chat and still
   * win; a runtime default the user already changed is never overwritten.
   */
  private async migrateInheritedPolicy(backend: RuntimeBackend, workspace: string): Promise<void> {
    if (this.state.prefs.agent?.migrated?.policy?.[workspace]) return;
    const inherited = this.state.prefs.pi?.toolPolicy, lspOff = this.state.prefs.pi?.lspEnabled === false;
    if (inherited === "full" || lspOff) {
      const settings = await backend.client.settings();
      if (inherited === "full" && settings.defaultPolicy === "ask") await backend.client.saveSettings({ defaultPolicy: "full" });
      // A pre-2.0 "LSP off" choice stays off (the runtime used to ignore it).
      if (lspOff && settings.lspEnabled !== false) await backend.client.saveSettings({ lspEnabled: false });
    }
    this.mutate(s => ({ prefs: { ...s.prefs, agent: { ...s.prefs.agent, migrated: { ...s.prefs.agent?.migrated,
      policy: { ...s.prefs.agent?.migrated?.policy, [workspace]: Date.now() } } } } }));
    this.persistPrefs();
  }

  /**
   * Read-only, idempotent import of this computer's former OpenCode database
   * and Pi CLI chats (sources are fixed by the supervisor; originals are never
   * modified). Done once per computer after success; a failure is retried on
   * the next connection. Remote runtimes have no local legacy sources.
   */
  private async importLegacyHistory(backend: RuntimeBackend): Promise<void> {
    if (this.currentHost()) return;
    const generation = this.connectionGeneration;
    const current = () => backend === this.runtime && generation === this.connectionGeneration;
    const migrated = this.state.prefs.agent?.migrated ?? {};
    if (migrated.opencode && migrated.piCli) return;
    const info = await backend.client.migrations();
    if (!current()) return;
    const mark = (key: "opencode" | "piCli") => {
      this.mutate(s => ({ prefs: { ...s.prefs, agent: { ...s.prefs.agent, migrated: { ...s.prefs.agent?.migrated, [key]: Date.now() } } } }));
      this.persistPrefs();
    };
    if (!migrated.opencode) {
      if (info.sources.opencode) {
        try { await backend.client.importOpenCode(); }
        catch (error) {
          await reconcileOpenCodeImport(error, info.sources.opencode, info, {
            read: () => backend.client.migrations(),
            current,
            notify: () => this.patchUi({ toast: "Подготовка истории продолжается в фоне. Повторный запуск не нужен." }),
          });
          this.patchUi({ toast: "История чатов доступна." });
        }
      }
      if (!current()) return;
      mark("opencode");
    }
    if (!migrated.piCli) {
      const metas = Object.values(this.state.prefs.piSessions ?? {});
      if (info.sources.piCli && metas.length) {
        const result = await backend.client.importPiCli(metas) as { results?: Array<{ code?: string; skipped?: string | null }> };
        // Per-chat failures are reported with codes and stay importable; only a clean pass is marked.
        const failed = (result.results ?? []).filter(r => r.code && r.code !== "source_missing").length;
        if (failed) throw new Error(`не удалось открыть чаты из внешнего источника: ${failed}`);
      }
      if (!current()) return;
      mark("piCli");
    }
  }

  /** Quarantined/unpublished cutover items of this workspace: visible and actionable. */
  private cutoverIssueList: CutoverReceiptDTO[] = [];
  cutoverIssues(): readonly CutoverReceiptDTO[] { return this.cutoverIssueList; }
  private async refreshCutoverIssues(backend: RuntimeBackend, installation: string, workspace: string): Promise<void> {
    try {
      const all = await backend.client.cutoverReceipts({ installation, workspace });
      if (backend !== this.runtime) return;
      this.cutoverIssueList = all.filter(r => r.state === "quarantined" || r.state === "received");
      this.mutate({});
    } catch { /* kept from the last answer; the runtime journal is authoritative */ }
  }
  /** Explicit retry with the same stable id (e.g. after importing history or restoring a chat). */
  async retryCutover(id: string): Promise<void> {
    const backend = this.runtime;
    if (!backend) return;
    try {
      const receipt = await backend.client.retryCutover(id);
      if (receipt.state === "accepted") {
        const done = new Set([receipt.legacyId]);
        if (receipt.kind === "queue") { this.mutate(s => ({ prefs: { ...s.prefs, queues: pruneQueues(s.prefs.queues ?? {}, done) } })); this.persistPrefs(); }
        else await taskScheduler().refresh();
      }
      this.patchUi({ toast: receipt.state === "accepted" ? "Восстановлено. Очередь приостановлена до вашей проверки." : receipt.reason ?? "Пока не удалось восстановить." });
    } catch (error) { this.patchUi({ toast: `Восстановление не удалось: ${errText(error)}` }); }
    await this.refreshCutoverIssues(backend, installationId(localStorage), this.state.prefs.workspaceKey ?? this.state.prefs.endpoint);
  }
  /** The user decided to drop a quarantined item; its journal row stays as an audit record. */
  async resolveCutover(id: string): Promise<void> {
    const backend = this.runtime;
    if (!backend) return;
    try {
      const receipt = await backend.client.resolveCutover(id);
      if (receipt.kind === "queue") { this.mutate(s => ({ prefs: { ...s.prefs, queues: pruneQueues(s.prefs.queues ?? {}, new Set([receipt.legacyId])) } })); this.persistPrefs(); }
    } catch (error) { this.patchUi({ toast: `Не удалось отметить элемент: ${errText(error)}` }); }
    await this.refreshCutoverIssues(backend, installationId(localStorage), this.state.prefs.workspaceKey ?? this.state.prefs.endpoint);
  }

  /** Original bytes of an old queued item's IndexedDB attachments; unreadable files are counted, not dropped. */
  private async legacyAttachmentParts(item: QueuedPrompt): Promise<{ parts: PromptPart[]; missing: number }> {
    const files = item.attachments?.files ?? [];
    if (!files.length || !item.attachments) return { parts: [], missing: 0 };
    const found = await attachmentDrafts.selected(item.attachments.scope, files.map(file => file.id));
    if (found.reduce((sum, file) => sum + file.size, 0) > 40 * 1024 * 1024) return { parts: [], missing: files.length };
    const parts: PromptPart[] = [];
    for (const file of found) parts.push({ type: "file", mime: file.mime, filename: file.name, url: await blobToDataUrl(file.blob) });
    return { parts, missing: files.length - found.length };
  }

  private async loadRuntimeMetadata(): Promise<void> {
    const gen = this.directoryGeneration,
      backend = this.backend,
      directory = this.state.directory;
    this.patchUi({ runtimeLoading: true });
    try {
      // One primary agent: there is no agent catalogue; compaction comes from runtime settings.
      const [prov, settings] = await Promise.all([
        backend.providers(undefined),
        backend.client.settings(),
      ]);
      if (gen !== this.directoryGeneration || backend !== this.backend) return;
      this.mutate({
        providers: prov.all ?? [],
        connectedProviderIds: prov.connected ?? [],
        modelCatalogChecking: prov.checking === true,
        providerDefaults: prov.default ?? null,
        configDefaultAgent: null,
        configModel: null,
        compaction: compactionOf(settings),
        agents: [],
      });
      if (prov.checking) void this.settleModelCatalog(backend);
    } catch (e) {
      if (gen === this.directoryGeneration && backend === this.backend) {
        if (directory && e instanceof ApiError && (e.filesystemDenied || e.status >= 500))
          this.noteProjectFailure(e);
        this.patchUi({ toast: `Не удалось загрузить модели и агентов: ${errText(e)}` });
      }
    } finally {
      if (gen === this.directoryGeneration && backend === this.backend)
        this.patchUi({ runtimeLoading: false });
    }
  }

  /** Primary (non-subagent) agents are the only ones selectable as the main conversation agent. */
  primaryAgentNames(): string[] {
    return this.state.agents
      .filter((a) => a.mode !== "subagent")
      .map((a) => a.name);
  }

  async retryConnection(): Promise<void> {
    await this.connect();
  }

  private noteProjectFailure(error: unknown): void {
    const {directory,runtime}=this.state, gen=this.directoryGeneration, backend=this.backend;
    if (directory) noteFolderDenial(error,runtime?.host==='local',directory,'snapshot',()=>{
      if (gen===this.directoryGeneration && backend===this.backend && this.state.directory===directory && this.state.connection.statusError)
        void this.retryProjectAccess().catch(e=>this.patchUi({toast:projectErrorText(e)}));
    });
    this.mutate(s => ({ connection: { ...s.connection, statusError: projectErrorText(error) } }));
  }

  /** Read-only project recovery: preserves selection, draft, queue and history.
   * It never dispatches queued work or restarts an external server. */
  async retryProjectAccess(): Promise<void> {
    const directory = this.state.directory, gen = this.directoryGeneration;
    if (!directory || this.state.connection.phase !== "connected") return;
    await this.resyncAfterReconnect(directory, gen, false);
    if (gen === this.directoryGeneration && !this.state.connection.statusError)
      await this.loadRuntimeMetadata();
  }

  /** Former manual server URL. The runtime endpoint is resolved natively; nothing is stored. */
  setEndpoint(_endpoint: string): void {
    this.patchUi({ toast: "Адрес сервера больше не настраивается: Enki подключается к своей среде выполнения." });
  }

  // ---------- projects / directories ----------

  isProjectExpanded(directory: string): boolean {
    return this.state.prefs.expandedProjects?.[directory] ?? this.state.directory === directory;
  }

  toggleProject(directory: string): void {
    const expanded = !this.isProjectExpanded(directory);
    this.mutate((s) => ({ prefs: { ...s.prefs,
      expandedProjects: { ...s.prefs.expandedProjects, [directory]: expanded },
    } }));
    this.persistPrefs();
    // Expanding the tree must not change the conversation, draft or event stream.
    if (expanded) void this.loadProjectSessions(directory);
  }

  async loadProjectSessions(directory: string, opts: { force?: boolean; more?: boolean } = {}): Promise<void> {
    if (this.state.connection.phase !== "connected") return;
    const previous = this.state.projectSessionLists[directory] ?? emptySidebarList();
    if (!opts.force && (previous.loading || (previous.loaded && !opts.more))) return;
    const request = (this.sidebarRequests.get(directory) ?? 0) + 1;
    this.sidebarRequests.set(directory, request);
    const generation = this.connectionGeneration;
    const limit = previous.limit + (opts.more ? 50 : 0);
    const journal = new Map<string, Session | null>();
    this.sidebarJournals.add(journal);
    const current = () => generation === this.connectionGeneration &&
      this.sidebarRequests.get(directory) === request;
    this.mutate((s) => ({ projectSessionLists: { ...s.projectSessionLists,
      [directory]: { ...previous, loading: true, error: null, limit },
    } }));
    try {
      const backend = this.backend;
      const [sessions, statuses] = await Promise.all([
        backend.listSessions(directory, { limit }),
        backend.sessionStatuses(directory),
      ]);
      if (!current()) return;
      for (const session of sessions) {
        const latest = journal.has(session.id) ? journal.get(session.id) : session;
        if (latest) this.rememberActivitySession(latest);
      }
      await this.reconcileUnreadSessions(directory);
      if (!current()) return;
      const attention = [...this.activitySessions.values()].filter(x => this.isUnread(x.id) && x.directory === directory);
      const scoped = mergeSidebarSessions([...attention, ...sessions], journal).filter((s) => s.directory === directory);
      for (const [id, status] of Object.entries(statuses))
        if (!this.activityStatus(id)) this.observeSessionStatus(id, status, directory);
      this.mutate((s) => ({ projectSessionLists: { ...s.projectSessionLists,
        [directory]: { sessions: scoped, loaded: true, loading: false, error: null, limit,
          hasMore: sessions.length >= limit },
      } }));
    } catch (e) {
      if (current()) this.mutate((s) => ({ projectSessionLists: { ...s.projectSessionLists,
        [directory]: { ...s.projectSessionLists[directory], loading: false, error: errText(e) },
      } }));
    } finally { this.sidebarJournals.delete(journal); }
  }

  async loadRecentSessions(archived = false, more = false): Promise<void> {
    if (this.state.connection.phase !== "connected") return;
    const previous = this.state.recentSessionList;
    if (more && (!previous.cursor || previous.loading || previous.archived !== archived)) return;
    const generation = this.connectionGeneration, request = ++this.recentRequest;
    const journal = new Map<string, Session | null>();
    this.sidebarJournals.add(journal);
    const current = () => generation === this.connectionGeneration && request === this.recentRequest;
    this.mutate({ recentSessionList: { ...(previous.archived === archived ? previous : emptyRecentList()),
      archived, loading: true, error: null },
    });
    try {
      // Runtime cursor pagination (ordered by update time); no assumption about id order.
      const page = await this.backend.recentSessions(archived, more ? previous.cursor ?? undefined : undefined);
      if (!current()) return;
      for (const session of page.sessions) this.rememberActivitySession(session);
      const sessions = mergeSidebarSessions([...(more ? previous.sessions : []), ...page.sessions], journal)
        .filter((s) => Boolean(s.time.archived) === archived);
      this.mutate({ recentSessionList: { ...this.state.recentSessionList, sessions, loaded: true,
        loading: false, cursor: page.cursor, hasMore: page.cursor !== null },
      });
    } catch (e) {
      if (current()) this.mutate({ recentSessionList: { ...this.state.recentSessionList,
        loading: false, error: errText(e) },
      });
    } finally { this.sidebarJournals.delete(journal); }
  }

  private updateSidebarSession(session: Session | null, id = session?.id): void {
    if (!id) return;
    for (const journal of this.sidebarJournals) journal.set(id, session);
    const change = new Map([[id, session]]);
    this.mutate((s) => ({
      projectSessionLists: Object.fromEntries(Object.entries(s.projectSessionLists).map(([dir, list]) => [dir, {
        ...list, sessions: mergeSidebarSessions(list.sessions, change).filter((x) => x.directory === dir),
      }])),
      recentSessionList: { ...s.recentSessionList,
        sessions: mergeSidebarSessions(s.recentSessionList.sessions, change)
          .filter((x) => Boolean(x.time.archived) === s.recentSessionList.archived),
      },
    }));
  }

  private indexSidebarEvent(event: ServerEvent): void {
    if (["session.created", "session.updated"].includes(event.type)) {
      const info = event.properties?.info as Session | undefined;
      if (info?.id && info.directory && info.time) {
        this.rememberActivitySession(info);
        this.updateSidebarSession(info);
        if (info.time.archived) this.clearUnread(info.id);
        if (event.type === "session.created") this.scheduleProjectRefresh();
      }
    }
    if (event.type === "session.deleted") {
      const id = event.properties?.sessionID ?? (event.properties?.info as Session | undefined)?.id;
      if (typeof id === "string") this.updateSidebarSession(null, id);
      this.scheduleProjectRefresh();
    }
  }

  private workshopFlights = new Map<string, Promise<WorkshopRecord>>();
  isWorkshopSession(session: Pick<Session, "id" | "directory">): boolean {
    return isWorkshopSession(this.state.prefs.workshop, session);
  }
  isWorkshopDirectory(directory: string): boolean { return this.state.prefs.workshop?.directory === directory; }
  async ensureWorkshop(): Promise<WorkshopRecord> {
    if (!isNative() || !isLocalComputer(this.state.prefs.endpoint, !!this.currentHost()))
      throw new Error("Выберите «Этот компьютер», чтобы открыть мастерскую.");
    if (this.state.connection.phase !== "connected") throw new Error("Среда выполнения Enki не подключена: мастерская недоступна.");
    const key = this.state.prefs.workspaceKey ?? this.state.prefs.endpoint;
    const pending = this.workshopFlights.get(key); if (pending) return pending;
    const backend = this.backend, previous = this.state.prefs.workshop, permission = accessRules(this.state.prefs.newAccess ?? "full");
    const work = (async () => {
      const paths = await backend.paths(null);
      const workspace = await prepareWorkshop(paths.home);
      const continued: { archive?: Session; continuation?: Session } = {};
      const record = await resolveWorkshop(backend, workspace, previous, permission,
        (archive, continuation) => { continued.archive = archive; continued.continuation = continuation; });
      // One write after every runtime acknowledgement: the pointer and the
      // visible provenance of a continued archive change together.
      const { archive, continuation } = continued;
      const origin = archive && continuation ? { [continuation.id]: { from: archive.id, fromEngine: "opencode",
        title: archive.title, directory: archive.directory, omitted: 0 } } : undefined;
      this.mutate(s => {
        const current = (s.prefs.workspaceKey ?? s.prefs.endpoint) === key;
        // Provenance is app-wide (kept across workspace switches); the pointer is per workspace.
        const prefs = origin ? {...s.prefs,handoffOrigins:{...s.prefs.handoffOrigins,...origin}} : s.prefs;
        return {prefs:current ? {...prefs,workshop:record}
          : {...prefs,endpointState:{...prefs.endpointState,[key]:{
            ...prefs.endpointState?.[key],workshop:record,
          }}}};
      });
      this.persistPrefs();
      return record;
    })();
    this.workshopFlights.set(key,work);
    try { return await work; } finally { if (this.workshopFlights.get(key) === work) this.workshopFlights.delete(key); }
  }
  async openWorkshop(): Promise<void> {
    const selection = this.directoryGeneration, session = this.state.activeSessionId;
    const key = this.state.prefs.workspaceKey ?? this.state.prefs.endpoint;
    try {
      const record = await this.ensureWorkshop();
      if ((this.state.prefs.workspaceKey ?? this.state.prefs.endpoint) !== key || selection !== this.directoryGeneration || session !== this.state.activeSessionId) return;
      await this.openChat(record.session);
    } catch (e) { if ((this.state.prefs.workspaceKey ?? this.state.prefs.endpoint) === key) this.patchUi({toast:errText(e)}); }
  }

  private projectRefreshSequence = 0;
  private projectPinCleanupFlight: Promise<void> | null = null;
  private reconcileOldProjectPins(backend: AgentBackend, generation: number, projects: Project[], sequence: number): void {
    const key = this.state.prefs.workspaceKey ?? this.state.prefs.endpoint;
    if (this.state.prefs.projectPinCleanup?.[key] || this.projectPinCleanupFlight) return;
    const live = () => backend === this.backend && generation === this.connectionGeneration && sequence === this.projectRefreshSequence;
    const known = new Set(projects.map(p => p.worktree));
    const candidates = (this.state.prefs.pinnedProjects ?? []).filter(dir => !known.has(dir)
      && dir !== this.state.directory && !this.isWorkshopDirectory(dir) && !this.isProjectlessDirectory(dir)
      && /^[a-f0-9]{8}-[a-f0-9-]{27}$/i.test(this.state.prefs.lastSessionByDir[dir] ?? ""));
    const pointers = new Map(candidates.map(dir => [dir, this.state.prefs.lastSessionByDir[dir]]));
    const work = (async () => {
      const empty = new Set<string>(); let failed = false, next = 0;
      // Exact, authoritative reads; never erase folders, session records or histories.
      await Promise.all(Array.from({ length: Math.min(2, candidates.length) }, async () => {
        while (next < candidates.length && live()) {
          const dir = candidates[next++];
          try { if (!(await backend.listSessions(dir, { limit: 1 })).length) empty.add(dir); }
          catch { failed = true; }
        }
      }));
      if (!live() || failed) return;
      const retire = new Set([...empty].filter(dir => pointers.get(dir) === this.state.prefs.lastSessionByDir[dir]
        && dir !== this.state.directory && !this.isWorkshopDirectory(dir)));
      this.mutate(s => ({ prefs: { ...s.prefs,
        projectPinCleanup: { ...s.prefs.projectPinCleanup, [key]: true },
        pinnedProjects: s.prefs.pinnedProjects?.filter(dir => !retire.has(dir)),
        hiddenProjects: [...new Set([...(s.prefs.hiddenProjects ?? []), ...retire])],
      } }));
      this.persistPrefs();
    })();
    this.projectPinCleanupFlight = work;
    void work.finally(() => { if (this.projectPinCleanupFlight === work) this.projectPinCleanupFlight = null; });
  }
  private projectRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  private scheduleProjectRefresh(): void {
    // Invalidate older HTTP snapshots immediately, coalesce a burst of deletes.
    this.projectRefreshSequence++;
    if (this.projectRefreshTimer) clearTimeout(this.projectRefreshTimer);
    const generation = this.connectionGeneration;
    this.projectRefreshTimer = setTimeout(() => {
      this.projectRefreshTimer = null;
      if (generation === this.connectionGeneration) void this.refreshProjects();
    }, 75);
  }
  async refreshProjects(): Promise<void> {
    if (this.state.connection.phase !== "connected") return;
    try {
      const backend = this.backend,
        gen = this.connectionGeneration;
      const sequence = ++this.projectRefreshSequence;
      const projects = await backend.projects();
      if (backend === this.backend && gen === this.connectionGeneration && sequence === this.projectRefreshSequence) {
        this.mutate({ projects });
        this.reconcileOldProjectPins(backend, gen, projects, sequence);
      }
    } catch (e) {
      this.patchUi({ toast: `Не удалось загрузить проекты: ${errText(e)}` });
    }
  }

  isProjectHidden(directory: string): boolean {
    return this.state.prefs.hiddenProjects?.includes(directory) ?? false;
  }

  removeProject(directory: string): void {
    if (this.isWorkshopDirectory(directory)) return;
    // This is a workspace-list operation, never a filesystem/session deletion.
    this.mutate((s) => ({ prefs: { ...s.prefs,
      hiddenProjects: [...new Set([...(s.prefs.hiddenProjects ?? []), directory])],
      pinnedProjects: s.prefs.pinnedProjects?.filter((dir) => dir !== directory),
      expandedProjects: { ...s.prefs.expandedProjects, [directory]: false },
    } }));
    this.persistPrefs();
  }

  restoreProject(directory: string): void {
    this.mutate((s) => ({ prefs: { ...s.prefs,
      hiddenProjects: s.prefs.hiddenProjects?.filter((dir) => dir !== directory),
      pinnedProjects: [...new Set([...(s.prefs.pinnedProjects ?? []), directory])],
    } }));
    this.persistPrefs();
  }

  async addProjectDirectory(dir: string): Promise<void> {
    const trimmed = dir.trim();
    if (!trimmed) return;
    this.mutate((s) => ({
      prefs: {
        ...s.prefs,
        hiddenProjects: s.prefs.hiddenProjects?.filter((path) => path !== trimmed),
        pinnedProjects: [
          ...new Set([...(s.prefs.pinnedProjects ?? []), trimmed]),
        ],
      },
      projects: [
        ...s.projects.filter((p) => p.worktree !== trimmed),
        { id: `local:${trimmed}`, worktree: trimmed, vcs: null, sandboxes: [] },
      ],
    }));
    await this.setDirectory(trimmed);
  }

  /** Move a chat into a project, or out of it into its own projectless folder.
   * The runtime refuses to move a session that is still working. */
  async moveSessionToProject(sessionID: string, directory: string | null): Promise<void> {
    const backend = this.backend, client = backend.client;
    const workspace = directory ? null : await client.prepareChatWorkspace(crypto.randomUUID());
    const target = workspace?.directory ?? directory;
    if (!target || backend !== this.runtime) return;
    await client.moveSession(sessionID, target);
    if (backend !== this.runtime) return;
    if (workspace) {
      this.mutate(s => ({ prefs: { ...s.prefs, ...this.workspacePrefs(workspace) } }));
      this.persistPrefs();
    }
    await this.refreshProjects();
    if (backend === this.runtime && this.state.activeSessionId === sessionID) await this.setDirectory(target, { sessionId: sessionID });
  }

  async setDirectory(
    directory: string | null,
    opts: { restoreSession?: boolean; sessionId?: string; materializeDraft?: boolean } = {},
  ): Promise<void> {
    // Creating the runtime folder is not navigation away from this composer.
    // Preserve the explicit selection before notifying subscribers of the new path.
    const draftModel = opts.materializeDraft && !this.state.directory && !this.state.activeSessionId
      && directory && this.isProjectlessDirectory(directory) && !opts.sessionId && !opts.restoreSession
      ? this.newDraftModel : undefined;
    this.invalidateSelection();
    this.newDraftModel = draftModel;
    const gen = ++this.directoryGeneration;
    this.listGeneration++; // in-flight list requests belong to the previous project
    this.streamAbort?.abort();
    this.streamAbort = null;
    this.mutate((s) => ({
      directory,
      sessions: [],
      archivedSessions: [],
      activeSessionId: directory
        ? opts.sessionId ?? (opts.restoreSession ? s.prefs.lastSessionByDir[directory] || null : null)
        : null,
      statuses: {},
      connection: { ...s.connection, statusError: null },
      prefs: {
        ...s.prefs,
        selectedDirectory: directory,
        lastSessionByDir: directory && opts.sessionId
          ? { ...s.prefs.lastSessionByDir, [directory]: opts.sessionId }
          : s.prefs.lastSessionByDir,
        expandedProjects: directory && !this.isProjectlessDirectory(directory) && !opts.restoreSession
          ? { ...s.prefs.expandedProjects, [directory]: true } : s.prefs.expandedProjects,
        newChatMode:
          !directory || this.isProjectlessDirectory(directory)
            ? "projectless"
            : "project",
      },
      ui: {
        ...s.ui,
        vcs: null,
        sessionListError: null,
        sendError: null,
        historyError: null,
        historyLoading: false,
        sessionListLoading: false,
      },
    }));
    this.persistPrefs();
    if (opts.sessionId) this.reconcileSlotStatus(opts.sessionId);
    // A chat clicked from another project paints its transcript as soon as the
    // messages arrive; do not wait for project metadata and the session list.
    const preloadHistory = opts.sessionId && directory ? this.loadHistory(opts.sessionId, directory) : null;
    const metadata = this.state.connection.phase === "connected"
      ? this.loadRuntimeMetadata()
      : Promise.resolve();
    if (!directory) {
      await metadata;
      return;
    }

    if (this.state.connection.phase === "connected")
      void this.backend.vcs(directory).then((vcs) => {
        if (gen === this.directoryGeneration) this.patchUi({ vcs });
      });
    await Promise.all([this.refreshSessions(), metadata, ...(preloadHistory ? [preloadHistory] : [])]);
    if (gen !== this.directoryGeneration) return;
    if (
      !opts.restoreSession &&
      !this.state.activeSessionId &&
      this.state.sessions.length > 0
    ) {
      // keep "new conversation" state by default; do not auto-open old sessions
    }
    void this.configureBrowser();
    void this.configureSharedTools().catch(error=>{if(gen===this.directoryGeneration)this.patchUi({toast:errText(error)});});
    this.startEventStream(directory, gen);
    // Queues and extension dialogs of this folder, in case events were missed.
    void this.restorePiRuntime(directory).catch(() => {});
    if ((opts.restoreSession || opts.sessionId) && this.state.activeSessionId) {
      const restored = this.state.activeSessionId;
      // Same rule as selectSession: a slot built only from live events is not history.
      const alreadyLoading = !!preloadHistory && opts.sessionId === restored;
      if (!alreadyLoading && (!this.state.chat.sessions[restored] || !this.historyLoaded.has(restored)))
        await this.loadHistory(restored, directory);
      if (gen !== this.directoryGeneration) return;
      if (!this.state.ui.historyError) this.markReadIfViewing();
    }
  }

  /**
   * Session list refresh. Uses its own request generation, never the project/stream
   * generation: a list refresh must not invalidate the live event stream (R1).
   */
  private listGeneration = 0;

  async refreshSessions(): Promise<void> {
    const directory = this.state.directory;
    const dirGen = this.directoryGeneration;
    if (!directory || this.state.connection.phase !== "connected") return;
    const myGen = ++this.listGeneration;
    const current = () =>
      myGen === this.listGeneration && dirGen === this.directoryGeneration;
    this.patchUi({ sessionListLoading: true, sessionListError: null });
    const read = <T,>(request: Promise<T>): Promise<T> => request.catch(error => {
      if (current()) this.noteProjectFailure(error);
      throw error;
    });
    try {
      // Native runtime chats and read-only imported archives come from one list.
      const backend = this.backend;
      const [sessions, statuses] = await Promise.all([
        read(backend.listSessions(directory)),
        read(backend.sessionStatuses(directory)),
      ]);
      if (!current()) return;
      for (const session of sessions)
        this.rememberActivitySession(session);
      const visible = sessions.filter((s) => !s.parentID);
      for (const [id, status] of Object.entries(statuses))
        this.observeSessionStatus(id, status, directory);
      this.rememberChatListing(directory, visible);
      this.mutate({
        sessions: visible.filter((s) => !s.time.archived),
        archivedSessions: visible.filter((s) => s.time.archived),
        statuses,
      });
    } catch (e) {
      if (current()) this.patchUi({ sessionListError: errText(e) });
    } finally {
      if (current()) this.patchUi({ sessionListLoading: false });
    }
  }

  // ---------- session selection / history ----------

  /** A background slot can lag the authoritative status; never let it paint a stale spinner. */
  private reconcileSlotStatus(sessionId: string): void {
    const live = this.activityStatus(sessionId), slot = this.state.chat.sessions[sessionId];
    if (!live || !slot) return;
    if (slot.status.type === live.type && !(live.type === "busy" || live.type === "retry")) return;
    this.mutate((s) => {
      const current = s.chat.sessions[sessionId];
      if (!current) return {};
      return { chat: { ...s.chat, sessions: { ...s.chat.sessions, [sessionId]: { ...current, status: live,
        ...(live.type === "busy" || live.type === "retry" ? { lastError: null, lastOutcome: null } : {}) } } } };
    });
  }

  async selectSession(sessionId: string | null): Promise<void> {
    if (!sessionId && this.state.directory && this.isWorkshopDirectory(this.state.directory))
      sessionId = this.state.prefs.workshop!.session.id;
    if (sessionId === this.state.activeSessionId) {
      this.markReadIfViewing();
      return;
    }
    this.invalidateSelection();
    const directory = this.state.directory;
    this.mutate((s) => ({
      activeSessionId: sessionId,
      ui: { ...s.ui, sendError: null, historyError: null, historyLoading: false },
      prefs: {
        ...s.prefs,
        lastSessionByDir: directory
          ? { ...s.prefs.lastSessionByDir, [directory]: sessionId ?? "" }
          : s.prefs.lastSessionByDir,
      },
    }));
    this.persistPrefs();
    if (!sessionId || !directory) return;
    // A slot kept from background events may still say "busy" after settlement.
    // Adopt the authoritative activity status before history paints, so opening
    // a finished chat never starts with a stale working spinner.
    this.reconcileSlotStatus(sessionId);
    // A slot created by live/background events or a status listing is NOT a
    // history read: load the authoritative page (with its cursor) once.
    if (!this.state.chat.sessions[sessionId] || !this.historyLoaded.has(sessionId)) {
      await this.loadHistory(sessionId, directory);
    } else {
      // Most recently viewed last: the LRU order of retained transcripts.
      this.historyLoaded.delete(sessionId); this.historyLoaded.add(sessionId);
    }
    if (!this.state.ui.historyError) this.markReadIfViewing();
    void this.refreshNotSent(sessionId);
  }

  // ---------- prompts refused before dispatch ----------

  /**
   * A send the runtime durably accepted and then refused before the SDK saw it
   * (a Hub failure during model preparation, a lost reservation). The ledger
   * keeps the exact input; the operation journal record says where it belongs.
   * These notices are derived from the durable journal on every view, so they
   * survive navigation and restarts, and disappear only when returned to the
   * draft or explicitly dismissed.
   */
  readonly notSent = new Map<string, { id: string; text: string; state: 'refused' | 'cancelled'; reason: string; record: Operation }[]>();
  private readonly notSentReasons = new Map<string, string>();
  private async settlePreDispatchRefusal(refusal: { id: string; sessionID: string; state: 'rejected' | 'cancelled'; error?: string }): Promise<void> {
    const here = this.state.runtime?.hostId ? `runtime:${this.state.runtime.hostId}` : null;
    if (!here) return;
    let records: Operation[];
    try { records = await operationJournal.list(this.state.prefs.workspaceKey ?? this.state.prefs.endpoint); }
    catch { return; }
    const record = records.find(r => r.id === refusal.id && r.sessionId === refusal.sessionID
      && r.state === 'accepted' && ledgerAuthority(r) === here);
    if (!record) return;
    if (!await operationJournal.settlePreDispatch(record, refusal.state === 'rejected' ? 'refused' : 'cancelled')) return;
    this.notSentReasons.set(record.id, refusal.error ?? "");
    void this.refreshNotSent(refusal.sessionID);
  }
  async refreshNotSent(sessionId: string | null): Promise<void> {
    if (!sessionId) return;
    const workspace = this.state.prefs.workspaceKey ?? this.state.prefs.endpoint;
    const here = this.state.runtime?.hostId ? `runtime:${this.state.runtime.hostId}` : null;
    const chat = this.state.chat.sessions[sessionId];
    let out: { id: string; text: string; state: 'refused' | 'cancelled'; reason: string; record: Operation }[] = [];
    try {
      const records = await operationJournal.list(workspace);
      const handled=new Set([...(this.state.prefs.recoveredOperations??[]),...(this.state.prefs.dismissedOperations??[])]);
      const laterRefusals=new Map<string,number>();
      const identity=(r:Operation)=>JSON.stringify([r.directory,r.authority,r.source,r.sourceId,r.model,r.text]);
      for(const r of records) if(r.sessionId===sessionId && r.state==='refused' && !r.attachments?.files.length && handled.has(r.id)) {
        const key=identity(r);
        laterRefusals.set(key,Math.max(laterRefusals.get(key)??0,r.updatedAt));
      }
      for (const record of records) {
        if (record.sessionId !== sessionId || (record.state !== 'refused' && record.state !== 'cancelled')) continue;
        if (Date.now() - record.updatedAt > NOT_SENT_WINDOW_MS) continue;
        // A restart replays the durable journal; without events yet, "the chat
        // moved on" cannot be proven, so age decides instead of showing it again.
        if (Date.now() - record.updatedAt > NOT_SENT_STALE_MS) continue;
        if (handled.has(record.id)) continue;
        // An earlier identical refusal is not another draft. Distinct text,
        // attachments and other ledger authorities remain recoverable.
        if (record.state==='refused' && !record.attachments?.files.length && (laterRefusals.get(identity(record))??-1)>=record.updatedAt) continue;
        // Positive proof in the transcript outranks everything: the message is there.
        if (chat?.messageOrder.includes(record.id)) continue;
        const fallback = record.state === 'cancelled' ? 'запрос остановлен' : 'отклонено до выполнения';
        let reason = this.notSentReasons.get(record.id)?.trim() || undefined;
        if (ledgerAuthority(record) === here && here) {
          try {
            const receipt = await this.backend.client.receipt(record.id);
            // SDK entry ids differ from client command ids. A persisted entry
            // proves delivery even if an older UI marked cancellation unsent.
            if (typeof receipt.entryId === 'string' && receipt.entryId) continue;
            reason ??= typeof receipt.error === 'string' && receipt.error.trim() ? receipt.error.trim() : undefined;
          }
          catch { /* the durable refusal stands; only the wording degrades */ }
        }
        out.push({ id: record.id, text: record.text, state: record.state, reason: reason ?? fallback, record });
      }
    } catch { return; }
    // Only the newest refusal of a chat is actionable. An older one describes an
    // attempt the person already retried, and once the chat has moved on after
    // it (a later message, answer or successful send) showing it again reads as
    // "the send just failed" — which is exactly how a stale banner was believed.
    out.sort((a, b) => b.record.updatedAt - a.record.updatedAt);
    const newest = out[0];
    if (workspace !== (this.state.prefs.workspaceKey ?? this.state.prefs.endpoint)) return;
    if (newest && (this.state.prefs.recoveredOperations?.includes(newest.id)
      || this.state.prefs.dismissedOperations?.includes(newest.id)
      || (chat?.lastEventAt ?? 0) > newest.record.updatedAt + 2_000)) out.length = 0;
    else if (newest) out = [newest];
    if (out.length) this.notSent.set(sessionId, out); else this.notSent.delete(sessionId);
    this.mutate({});
  }
  dismissNotSent(sessionId: string, id: string): void {
    this.mutate(s => ({ prefs: { ...s.prefs, dismissedOperations: [...new Set([...(s.prefs.dismissedOperations ?? []), id])] } }));
    this.persistPrefs();
    const list = this.notSent.get(sessionId)?.filter(n => n.id !== id);
    if (list?.length) this.notSent.set(sessionId, list); else this.notSent.delete(sessionId);
    this.mutate({});
  }
  async returnNotSent(sessionId: string, record: Operation): Promise<void> {
    try {
      const reason=this.notSent.get(sessionId)?.find(item=>item.id===record.id)?.reason;
      const message = await this.restoreOperationDraft(record);
      this.patchUi({ toast: message, ...(this.state.activeSessionId===sessionId && reason && this.state.ui.sendError===reason ? {sendError:null} : {}) });
      await this.refreshNotSent(sessionId);
    } catch (error) {
      this.patchUi({ toast: error instanceof Error ? error.message : String(error) });
    }
  }

  /**
   * Loaded transcripts are a cache of the durable runtime history, not its only
   * copy: beyond RETAINED_TRANSCRIPTS the least recently viewed IDLE chats are
   * released (messages/parts/cursor) and reload authoritatively on activation.
   * Never the active chat, a running/retrying chat, or one with a pending
   * permission/question; drafts, queues and statuses live elsewhere.
   */
  private evictInactiveTranscripts(): void {
    const victims = transcriptVictims(this.state, this.historyLoaded, id => this.activityStatus(id)?.type);
    if (!victims.length) return;
    for (const id of victims) this.historyLoaded.delete(id);
    this.mutate((s) => {
      const sessions = { ...s.chat.sessions }, cursors = { ...(s.historyCursors ?? {}) }, exhausted = { ...(s.olderExhausted ?? {}) };
      for (const id of victims) { delete sessions[id]; delete cursors[id]; delete exhausted[id]; }
      return { chat: { ...s.chat, sessions }, historyCursors: cursors, olderExhausted: exhausted };
    });
  }

  async loadHistory(sessionId: string, directory: string): Promise<void> {
    this.historyAbort?.abort();
    const controller = new AbortController();
    this.historyAbort = controller;
    const gen = this.directoryGeneration,
      request = ++this.historyGeneration;
    const journal = new HistoryJournal();
    this.historyJournals.add(journal);
    this.patchUi({ historyLoading: true, historyError: null });
    try {
      const { messages, before } = await this.engine(
        this.engineIdFor(sessionId, directory),
      ).messages(sessionId, {
        directory,
        limit: 200,
        signal: controller.signal,
      });
      if (
        gen !== this.directoryGeneration ||
        this.state.activeSessionId !== sessionId ||
        request !== this.historyGeneration
      )
        return;
      // Too much changed while the page loaded: never merge a snapshot over an
      // incomplete journal; say so (the history error offers a retry).
      if (journal.overflowed) {
        this.patchUi({ historyError: "История сильно изменилась во время загрузки. Повторите загрузку." });
        return;
      }
      this.mutate((s) => {
        const chat: ChatRootState = {
          ...s.chat,
          sessions: { ...s.chat.sessions },
        };
        const previous = chat.sessions[sessionId];
        // Retain previously paginated history; replay post-request events over the snapshot.
        applyHistory(chat, sessionId, messages);
        const authoritative = this.activityStatus(sessionId);
        if (authoritative && chat.sessions[sessionId]) {
          chat.sessions[sessionId].status = authoritative;
          if (authoritative.type === "busy" || authoritative.type === "retry") {
            chat.sessions[sessionId].lastError = null;
            chat.sessions[sessionId].lastOutcome = null;
          }
        }
        // Ids are random (Pi SDK entries), so "older" means "earlier in the
        // previous window than this page's first message", never `id < first`.
        // Without an overlap the old window is dropped and the new cursor wins.
        const overlap = previous && messages.length ? previous.messageOrder.indexOf(messages[0].info.id) : -1;
        const older = previous && overlap > 0 ? previous.messageOrder.slice(0, overlap) : [];
        if (previous && older.length) {
          prependHistory(
            chat,
            sessionId,
            older.map((id) => ({
              info: previous.messages[id],
              parts: (previous.partsByMessage[id] ?? []).map(
                (p) => previous.parts[p],
              ),
            })),
          );
        }
        reconcileHistoryEvents(chat, sessionId, previous, journal.events);
        return {
          chat,
          historyCursors: {
            ...s.historyCursors,
            [sessionId]: older.length ? s.historyCursors[sessionId] : (before ?? null),
          },
          olderExhausted: {
            ...s.olderExhausted,
            [sessionId]: older.length ? s.olderExhausted[sessionId] : !before,
          },
        };
      });
      this.historyLoaded.add(sessionId);
      this.evictInactiveTranscripts();
    } catch (e) {
      if (
        gen === this.directoryGeneration &&
        request === this.historyGeneration
      ) {
        if (e instanceof ApiError && (e.filesystemDenied || e.status >= 500))
          this.noteProjectFailure(e);
        this.patchUi({ historyError: errText(e) });
      }
    } finally {
      this.historyJournals.delete(journal);
      if (this.historyAbort === controller) this.historyAbort = null;
      if (
        gen === this.directoryGeneration &&
        request === this.historyGeneration
      )
        this.patchUi({ historyLoading: false });
    }
  }

  private workspacePrefs(workspace: { root: string; directory: string }) {
    const prefs = this.state.prefs;
    return {
      projectlessRoot: workspace.root,
      projectlessRoots: [...new Set([...(prefs.projectlessRoots ?? []), ...(prefs.projectlessRoot ? [prefs.projectlessRoot] : []), workspace.root])],
      projectlessDirectories: [...new Set([...(prefs.projectlessDirectories ?? []), workspace.directory])],
    };
  }

  isProjectlessDirectory(dir: string): boolean {
    const root = this.state.prefs.projectlessRoot;
    return (
      (this.state.prefs.projectlessDirectories ?? []).includes(dir) ||
      (!!root && pathIsWithin(dir, root)) ||
      (this.state.prefs.projectlessRoots ?? []).some(parent => !!parent && pathIsWithin(dir, parent))
    );
  }
  isProjectless(): boolean {
    return (
      !this.state.directory || this.isProjectlessDirectory(this.state.directory)
    );
  }
  projectDirectories(): string[] {
    return [
      ...new Set([
        ...this.state.projects.map((p) => p.worktree),
        ...(this.state.prefs.pinnedProjects ?? []),
        ...(this.state.directory ? [this.state.directory] : []),
      ]),
    ].filter((p) => p && p !== "/" && !this.isProjectlessDirectory(p) && !this.isWorkshopDirectory(p) && !this.isProjectHidden(p));
  }
  chatSessions(archived = false): Session[] {
    return (this.state.prefs.projectlessSessions ?? [])
      .filter((x) => Boolean(x.time.archived) === archived)
      .sort((a, b) => b.time.updated - a.time.updated);
  }
  saveHandoffDraft(key: string, session: Session, text: string): void {
    this.mutate((s) => {
      const append = (prefs: Partial<Prefs>) => ({ ...prefs, drafts: { ...prefs.drafts,
        [session.id]: [prefs.drafts?.[session.id], text].filter(Boolean).join("\n\n"),
      } });
      const prefs = key === (s.prefs.workspaceKey ?? s.prefs.endpoint)
        ? { ...s.prefs, ...append(s.prefs) }
        : { ...s.prefs, endpointState: { ...s.prefs.endpointState,
          [key]: append(s.prefs.endpointState?.[key] ?? {}),
        } };
      return { prefs };
    });
    this.persistPrefs();
  }

  /** Metadata of the open chat also includes children hidden from root listings. */
  activeSession(): Session | undefined {
    const id = this.state.activeSessionId;
    if (!id) return;
    // The root list already belongs to the open directory; cached children need
    // an explicit directory check because activity spans several projects.
    const listed = this.state.sessions.find(s => s.id === id);
    if (listed) return listed;
    const cached = this.activitySessions.get(id);
    return cached?.directory === this.state.directory ? cached : undefined;
  }

  async openChat(session: Session): Promise<void> {
    const generation = this.connectionGeneration;
    let selection = this.selectionGeneration;
    if (session.directory !== this.state.directory) {
      const switching = this.setDirectory(session.directory, { sessionId: session.id });
      selection = this.selectionGeneration;
      await switching;
    }
    // setDirectory may have been superseded by a user's later selection.
    if (generation === this.connectionGeneration && selection === this.selectionGeneration
      && this.state.directory === session.directory) {
      this.rememberActivitySession(session);
      await this.selectSession(session.id);
    }
  }
  private rememberChatListing(directory: string, sessions: Session[]): void {
    if (!this.isProjectlessDirectory(directory)) return;
    this.mutate((s) => ({
      prefs: {
        ...s.prefs,
        projectlessSessions: [
          ...(s.prefs.projectlessSessions ?? []).filter(
            (x) => x.directory !== directory,
          ),
          ...sessions,
        ],
      },
    }));
    this.persistPrefs();
  }
  async ensureChatWorkspace(): Promise<boolean> {
    if (this.state.directory) return true;
    if (!this.engineReady()) return false;
    if (!this.backend.capabilities.projectlessChat) {
      this.patchUi({ sendError: "Этот агент требует выбранного проекта." });
      return false;
    }
    if (this.workspacePromise) return this.workspacePromise;
    const gen = this.directoryGeneration,
      backend = this.backend;
    this.patchUi({ workspacePreparing: true, sendError: null });
    const p = (async () => {
      try {
        // The runtime creates the managed chat folder where it runs (this
        // computer or the SSH host), so the agent's tools see the same path.
        const workspace = await backend.client.prepareChatWorkspace(crypto.randomUUID());
        if (gen !== this.directoryGeneration || backend !== this.backend)
          return false;
        const draft = this.getDraft();
        this.mutate((s) => ({
          prefs: {
            ...s.prefs,
            ...this.workspacePrefs(workspace),
            drafts: {
              ...s.prefs.drafts,
              [draftKey(null, workspace.directory)]: draft,
            },
            dictationOrigins: setDraftOrigin(s.prefs.dictationOrigins, draftKey(null, workspace.directory),
              s.prefs.dictationOrigins?.[draftKey(null, null)] ?? []),
          },
        }));
        const nextGen = this.directoryGeneration + 1;
        // Selecting the new directory updates state synchronously, while its
        // session index, runtime metadata and event streams hydrate in the
        // background. Browser-first chat must not wait for those unrelated
        // reads before it can create its scoped agent session.
        void this.setDirectory(workspace.directory, { materializeDraft: true }).catch((error) => {
          if (nextGen === this.directoryGeneration && backend === this.backend)
            this.patchUi({ sendError: errText(error) });
        });
        return nextGen === this.directoryGeneration && backend === this.backend;
      } catch (e) {
        if (gen === this.directoryGeneration && backend === this.backend)
          this.patchUi({ sendError: errText(e) });
        return false;
      } finally {
        if (backend === this.backend) this.patchUi({ workspacePreparing: false });
      }
    })();
    this.workspacePromise = p;
    try {
      return await p;
    } finally {
      if (this.workspacePromise === p) this.workspacePromise = null;
    }
  }

  async newSession(): Promise<void> {
    // Composer targets the "new conversation" slot; the session is created lazily on first send.
    await this.setDirectory(null);
  }

  async createSessionNow(title?: string): Promise<Session | null> {
    const directory = this.state.directory;
    if (!directory) return null;
    if (this.isWorkshopDirectory(directory)) { await this.openWorkshop(); return this.state.prefs.workshop?.session ?? null; }
    if (!this.engineReady()) { this.patchUi({ toast: "Среда выполнения Enki не подключена." }); return null; }
    const gen = this.directoryGeneration;
    const selection = this.selectionGeneration;
    const endpoint = this.backend.endpoint;
    const choice = this.getModelChoice();
    try {
      const session = await this.backend.createSession({
        directory,
        title,
        permission: accessRules(this.state.prefs.newAccess ?? "full"),
        model: choice
          ? {
              id: choice.modelID,
              providerID: choice.providerID,
              variant: choice.variant ?? undefined,
            }
          : undefined,
      });
      // Identity guard: the session belongs to the project it was requested for. If the
      // user already switched projects, never inject/select it here (R3).
      if (
        gen !== this.directoryGeneration ||
        this.state.directory !== directory ||
        this.backend.endpoint !== endpoint
      ) {
        return session;
      }
      this.rememberActivitySession(session);
      this.mutate((s) => ({
        sessions: [session, ...s.sessions.filter((x) => x.id !== session.id)],
      }));
      this.updateSidebarSession(session);
      // Creation may finish after the owner selected another chat in this
      // SAME directory (or selected away and back). Keep the new chat listed,
      // but never let a stale completion take over the owner's newer view.
      if (selection === this.selectionGeneration) await this.selectSession(session.id);
      return session;
    } catch (e) {
      if (gen === this.directoryGeneration)
        this.patchUi({ toast: `Не удалось создать чат: ${errText(e)}` });
      return null;
    }
  }

  async renameSession(session: Session, title: string): Promise<void> {
    if (this.isWorkshopSession(session)) { this.patchUi({toast:"Мастерскую нельзя переименовать, архивировать или удалить."}); return; }
    const gen = this.connectionGeneration;
    const backend = this.engine(this.engineIdFor(session.id, session.directory));
    try {
      const updated = await backend.updateSession(
        session.id,
        { title },
        session.directory,
      );
      if (gen !== this.connectionGeneration || !this.engineStillActive(backend))
        return;
      this.updateSidebarSession(updated);
      this.mutate((s) => ({
        sessions: s.sessions.map((x) => (x.id === updated.id ? updated : x)),
        prefs: {
          ...s.prefs,
          projectlessSessions: s.prefs.projectlessSessions?.map((x) =>
            x.id === updated.id ? updated : x,
          ),
        },
      }));
    } catch (e) {
      if (gen !== this.connectionGeneration || !this.engineStillActive(backend))
        return;
      this.patchUi({ toast: `Не удалось переименовать чат: ${errText(e)}` });
    }
  }

  async archiveSession(session: Session): Promise<void> {
    if (this.isWorkshopSession(session)) { this.patchUi({toast:"Мастерская защищена от удаления и архивирования."}); return; }
    const gen = this.connectionGeneration;
    const backend = this.engine(this.engineIdFor(session.id, session.directory));
    try {
      const updated = await backend.updateSession(
        session.id,
        { time: { archived: Date.now() } },
        session.directory,
      );
      if (gen !== this.connectionGeneration || !this.engineStillActive(backend))
        return;
      this.clearUnread(session.id);
      this.updateSidebarSession(updated);
      this.mutate((s) => ({
        sessions: s.sessions.filter((x) => x.id !== session.id),
        archivedSessions:
          updated.directory === s.directory
            ? [
                updated,
                ...s.archivedSessions.filter((x) => x.id !== session.id),
              ]
            : s.archivedSessions,
        activeSessionId:
          s.activeSessionId === session.id ? null : s.activeSessionId,
        prefs: {
          ...s.prefs,
          projectlessSessions: s.prefs.projectlessSessions?.map((x) =>
            x.id === updated.id ? updated : x,
          ),
          lastSessionByDir:
            s.prefs.lastSessionByDir[session.directory] === session.id
              ? { ...s.prefs.lastSessionByDir, [session.directory]: "" }
              : s.prefs.lastSessionByDir,
        },
      }));
      this.persistPrefs();
      this.patchUi({ toast: "Чат перемещён в архив" });
    } catch (e) {
      if (gen !== this.connectionGeneration || !this.engineStillActive(backend))
        return;
      this.patchUi({ toast: `Не удалось архивировать чат: ${errText(e)}` });
    }
  }

  async unarchiveSession(session: Session): Promise<void> {
    const gen = this.connectionGeneration;
    const backend = this.engine(this.engineIdFor(session.id, session.directory));
    try {
      const updated = await backend.updateSession(
        session.id,
        { time: { archived: 0 } },
        session.directory,
      );
      if (gen !== this.connectionGeneration || !this.engineStillActive(backend))
        return;
      this.updateSidebarSession(updated);
      this.mutate((s) => ({
        archivedSessions: s.archivedSessions.filter((x) => x.id !== session.id),
        prefs: {
          ...s.prefs,
          projectlessSessions: s.prefs.projectlessSessions?.map((x) =>
            x.id === updated.id
              ? { ...updated, time: { ...updated.time, archived: undefined } }
              : x,
          ),
        },
        sessions:
          updated.directory !== s.directory ||
          s.sessions.some((x) => x.id === session.id)
            ? s.sessions
            : [
                { ...updated, time: { ...updated.time, archived: undefined } },
                ...s.sessions,
              ],
      }));
      this.patchUi({ toast: "Чат восстановлен из архива" });
    } catch (e) {
      if (gen !== this.connectionGeneration || !this.engineStillActive(backend))
        return;
      this.patchUi({ toast: `Не удалось восстановить чат: ${errText(e)}` });
    }
  }

  async deleteSession(session: Session): Promise<void> {
    if (this.isWorkshopSession(session)) { this.patchUi({toast:"Мастерская защищена от удаления и архивирования."}); return; }
    const gen = this.connectionGeneration;
    const backend = this.engine(this.engineIdFor(session.id, session.directory));
    try {
      await backend.deleteSession(session.id, session.directory);
      if (gen !== this.connectionGeneration || !this.engineStillActive(backend))
        return;
      this.forgetActivity(session.id);
      this.mutate((s) => ({
        sessions: s.sessions.filter((x) => x.id !== session.id),
        archivedSessions: s.archivedSessions.filter((x) => x.id !== session.id),
        activeSessionId:
          s.activeSessionId === session.id ? null : s.activeSessionId,
        ui: { ...s.ui, confirmDelete: null },
        prefs: {
          ...s.prefs,
          projectlessSessions: s.prefs.projectlessSessions?.filter(
            (x) => x.id !== session.id,
          ),
          lastSessionByDir:
            s.prefs.lastSessionByDir[session.directory] === session.id
              ? { ...s.prefs.lastSessionByDir, [session.directory]: "" }
              : s.prefs.lastSessionByDir,
        },
      }));
      this.persistPrefs();
      this.patchUi({ toast: "Чат удалён безвозвратно" });
    } catch (e) {
      if (gen !== this.connectionGeneration || !this.engineStillActive(backend))
        return;
      this.patchUi({ toast: `Не удалось удалить чат: ${errText(e)}` });
    }
  }

  // ---------- model / agent selection ----------

  /**
   * One catalogue (the runtime's providers). Saved choices resolve from the
   * unprefixed keys and from the former Pi chats' `pi::` keys alike.
   */
  getModelChoice(
    _engine: EngineId = this.engineIdFor(),
    directoryOverride?: string | null,
  ): ModelChoice | null {
    const state = directoryOverride !== undefined && directoryOverride !== this.state.directory
      ? { ...this.state, directory: directoryOverride }
      : this.state;
    return chooseModel(state, {
      projectless: !state.directory || this.isProjectlessDirectory(state.directory),
      activeModel: this.activeSession()?.model,
      draftChoice: state.directory===this.state.directory ? this.newDraftModel : undefined,
      defaultVariant: (p, m) => this.defaultVariant(p, m),
    });
  }

  /**
   * The saved model of an explicit (possibly background) chat, resolved with
   * the same policy as the visible one but without selecting it or touching
   * the visible chat's choice.
   */
  modelChoiceForSession(session: Pick<Session, "id" | "directory" | "model">): ModelChoice | null {
    return chooseModel({ ...this.state, directory: session.directory, activeSessionId: session.id }, {
      projectless: this.isProjectlessDirectory(session.directory),
      activeModel: session.model,
      defaultVariant: (p, m) => this.defaultVariant(p, m),
    });
  }

  /** Configured entries for connection diagnostics. The chat picker separately
   * requires current access; the SDK's unrelated built-ins never become rows. */
  piModelOptions(): {
    providerID: string;
    modelID: string;
    label: string;
    source: "catalog" | "custom";
    verified: boolean;
  }[] {
    const verified = this.state.prefs.pi?.verifiedModel;
    const verifiedModels = this.state.prefs.pi?.verifiedModels ?? {};
    type Option = {
      providerID: string;
      modelID: string;
      label: string;
      source: "catalog" | "custom";
      verified: boolean;
    };
    const out: Option[] = this.configuredProvidersWithModels().flatMap((provider) => Object.values(provider.models).map((m) => ({
      providerID: provider.id,
      modelID: m.id,
      label: m.name ?? m.id,
      source: "catalog" as const,
      verified: verified === `${provider.id}/${m.id}` || Boolean(verifiedModels[`${provider.id}/${m.id}`]),
    })));
    const custom = parseModelId(this.state.prefs.pi?.customModel);
    if (custom && !out.some((m) => m.providerID === custom.providerID && m.modelID === custom.modelID))
      out.unshift({
        ...custom,
        label: custom.modelID,
        source: "custom",
        verified: verified === `${custom.providerID}/${custom.modelID}` || Boolean(verifiedModels[`${custom.providerID}/${custom.modelID}`]),
      });
    return out;
  }

  setPiCustomModel(value: string): void {
    const parsed = parseModelId(value);
    this.setPiSettings({
      customModel: parsed ? `${parsed.providerID}/${parsed.modelID}` : undefined,
      // Preserve evidence for other models when changing the custom id.
    });
  }

  /**
   * The only honest readiness check: send the smallest possible real prompt and
   * see whether the provider answers. A configured model proves nothing about
   * credentials, endpoint or entitlement.
   */
  async checkPiModelAccess(modelId?: string, signal?: AbortSignal): Promise<{ ok: boolean; detail: string }> {
    const choice = modelId ? parseModelId(modelId) : this.getModelChoice();
    if (!choice)
      return { ok: false, detail: "Модель не выбрана." };
    const id = `${choice.providerID}/${choice.modelID}`;
    try {
      // Hub-coordinated models are checked by the Hub (the runtime answers 409); no UI lease.
      await modelServices.ensureLocal(choice.providerID, choice.modelID, RUNTIME_AGENT_ID, {signal});
      signal?.throwIfAborted();
      // A real minimal request through the runtime (no session, no tools).
      const result = await this.backend.client.checkModel(choice.providerID, choice.modelID, signal);
      if (!result.ok) throw new Error(result.detail || "Модель не ответила.");
      const detail = result.detail;
      this.setPiSettings({
        verifiedModel: id,
        verifiedModels: { ...this.state.prefs.pi?.verifiedModels, [id]: Date.now() },
      });
      return { ok: true, detail };
    } catch (e) {
      const verifiedModels = { ...this.state.prefs.pi?.verifiedModels };
      delete verifiedModels[id];
      this.setPiSettings({
        verifiedModel: this.state.prefs.pi?.verifiedModel === id ? undefined : this.state.prefs.pi?.verifiedModel,
        verifiedModels,
      });
      return { ok: false, detail: errText(e) };
    }
  }

  private defaultVariant(providerID: string, modelID: string): string | null {
    if(providerID==='local-qwen4'&&modelID==='qwen4-35b-a3b')return 'low';
    return this.modelInfo(providerID, modelID)?.variants?.medium
      ? "medium"
      : null;
  }

  setModelChoice(
    providerID: string,
    modelID: string,
    variant?: string | null,
    automaticBrowser = false,
  ): void {
    this.modelSelectionRevision++;
    const engine = this.engineIdFor();
    if (!modelServices.allowed(providerID, modelID, engine)) {
      this.patchUi({ sendError: "Эта модель недоступна выбранному агенту. Проверьте сервис моделей." });
      return;
    }
    // No residency control here: choosing a model never loads/unloads one. The
    // runtime prepares the exact model (Hub lease included) at delivery.
    this.commitModelChoice(providerID, modelID, variant, automaticBrowser);
  }

  /** The runtime is delivering (or unsure about) an item of this chat's queue. */
  private queueBusy(session: string): boolean {
    return (this.state.queues[session]?.items ?? []).some(item => item.state !== "ready");
  }


  private modelSelectionRevision = 0;
  /**
   * Explicit model choice. An existing idle chat gets ONE durable runtime
   * `model.transition` (the worker fits the history, summarizes with the
   * current model when needed and takes the Hub lease for the exact model it
   * uses next); the choice is written only when it completed. A busy chat is
   * never interrupted and its running model is never unloaded: the choice is
   * deferred to the next prompt, which passes the same worker gate at
   * delivery (manual, queued and timed alike). On failure, the previous
   * choice, the draft and the queue stay exactly as they were.
   */
  async selectModel(providerID: string, modelID: string, variant?: string | null, signal?: AbortSignal, progress?: (message: string) => void, resetContext = false): Promise<boolean> {
    const revision = ++this.modelSelectionRevision;
    const directory = this.state.directory, session = this.state.activeSessionId;
    const generation = this.directoryGeneration, backend = this.backend;
    const current = () => !signal?.aborted && revision === this.modelSelectionRevision && generation === this.directoryGeneration &&
      directory === this.state.directory && session === this.state.activeSessionId && backend === this.backend;
    if (session && this.modelTransitionLocks.has(session)) throw new Error("Дождитесь завершения текущей смены модели.");
    if (!this.configuredProvidersWithModels().some(p => p.id === providerID && Boolean(p.models[modelID])))
      throw new Error("Эта модель не настроена. Обновите список моделей или проверьте настройки провайдера.");
    if (!modelServices.allowed(providerID, modelID, this.engineIdFor()))
      throw new Error("Эта модель недоступна выбранному агенту. Проверьте сервис моделей.");
    const health = await backend.client.health();
    if (!current()) return false;
    if (!health.healthy) throw new Error("Нет связи со средой выполнения Enki. Повтори через несколько секунд; если повторяется каждый раз — перезапусти Enki.");
    if (!modelServices.manages(providerID, modelID) && !this.state.connectedProviderIds.includes(providerID))
      throw new Error("Провайдер сейчас недоступен. Проверьте его настройки подключения; пока можно выбрать другую модель.");
    // Only a blank draft has no SDK context to fit first. Never preempt source compaction.
    if (!session) {
      await modelServices.warmDraft(providerID,modelID,this.engineIdFor(),signal);
      if (!current()) return false;
    }
    if (!session || !directory || this.isLegacySession(session)) { this.commitModelChoice(providerID, modelID, variant); return true; }
    if (this.isRunning(session) || this.queueBusy(session) || this.state.ui.sending) {
      if(health.scheduleChoice){
        await backend.client.scheduleChoice(session,directory,{providerID,modelID,variant:variant??null});
        if(!current())return false;
      }
      this.commitModelChoice(providerID, modelID, variant);
      progress?.("Агент сейчас работает: текущая работа и её модель не прерываются. Выбранная модель будет подготовлена перед следующим запросом.");
      return true;
    }
    const transitionEndpoint = this.state.prefs.endpoint;
    const id = `model-transition-${crypto.randomUUID()}`;
    const listener = (p: ContextTransitionProgress) => { if (p.operation === id && current()) progress?.(transitionText(p)); };
    this.modelTransitionLocks.add(session);
    this.transitionListeners.add(listener);
    try {
      const outcome = await requestModelTransition(backend.client, { id, sessionID: session, directory, model: { providerID, modelID, variant: variant ?? null },
        resetContext, signal, progress: () => this.transitionProgress.get(id) ?? null });
      switch (outcome.kind) {
        case "applied":
          // The runtime session now uses the target: record it for THAT chat even if the user moved on.
          if (backend !== this.runtime || this.state.prefs.endpoint !== transitionEndpoint) return false;
          this.commitSessionModelChoice(session, providerID, modelID, variant);
          if(current() && !this.currentHost() && (providerID==='local-qwen4'||modelServices.mismatch(providerID,modelID,this.engineIdFor()))) {
            progress?.('Ожидаем загрузку модели на видеокарте…');
            await modelServices.warmDraft(providerID,modelID,this.engineIdFor(),signal);
          }
          return current();
        case "deferred":
          if (!current()) return false;
          this.commitModelChoice(providerID, modelID, variant);
          progress?.("Агент начал работу: выбранная модель будет подготовлена перед следующим запросом.");
          return true;
        case "detached": return false;
        case "cancelled": throw new Error(`${outcome.message} Прежняя модель, черновик и очередь сохранены.`);
        case "unknown": throw new Error(outcome.message);
        case "failed": {
          const error = new Error(`${outcome.message} Прежняя модель, черновик и очередь сохранены.${recoveryText(outcome.recovery)}`) as Error & { transitionRecovery?: TransitionRecovery[] };
          if (outcome.recovery?.length) error.transitionRecovery = outcome.recovery;
          throw error;
        }
      }
    } finally {
      this.transitionListeners.delete(listener);
      this.modelTransitionLocks.delete(session);
    }
  }

  private commitSessionModelChoice(session: string, providerID: string, modelID: string, variant?: string | null): void {
    const key = modelScope(this.engineIdFor(), `session:${session}`);
    this.mutate(s => ({ prefs: { ...s.prefs, modelChoice: { ...s.prefs.modelChoice, [key]: { providerID, modelID, variant: variant ?? null } } } }));
    this.persistPrefs();
  }

  /** A scoped runtime acknowledgement, emitted only after its canonical SDK select. */
  private projectMigratedModel(properties: unknown, directory: unknown): void {
    if((properties as {scheduled?:boolean}|null)?.scheduled)return;
    const plain = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" &&
      !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));
    const id = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 1024 &&
      value.trim() === value && !/[\x00-\x1f\x7f]/.test(value);
    const model = (value: unknown): value is Pick<ModelChoice, "providerID" | "modelID"> => plain(value) &&
      Object.keys(value).length === 2 && id(value.providerID) && id(value.modelID);
    if (typeof directory !== "string" || !directory || !plain(properties) || Object.keys(properties).length !== 3 ||
        !id(properties.sessionID) || !model(properties.from) || !model(properties.to)) return;
    const { sessionID, from, to } = properties;
    if (from.providerID === to.providerID && from.modelID === to.modelID) return;
    const session = this.state.sessions.find(s => s.id === sessionID) ?? this.state.archivedSessions.find(s => s.id === sessionID) ??
      this.activitySessions.get(sessionID) ?? this.state.recentSessionList.sessions.find(s => s.id === sessionID) ??
      this.state.projectSessionLists[directory]?.sessions.find(s => s.id === sessionID) ??
      this.state.prefs.projectlessSessions?.find(s => s.id === sessionID);
    if (!session || session.directory !== directory || session.origin?.kind === "opencode") return;
    const key = `session:${sessionID}`;
    // Use the same plain-before-pi:: precedence as chooseModel. A newer explicit
    // choice wins; a folder/global alias creates an override for THIS chat only.
    const choice = legacyModelChoice(this.state, key) ??
      legacyModelChoice(this.state, this.isProjectlessDirectory(directory) ? "@chats" : directory) ??
      legacyModelChoice(this.state, "*");
    if (!choice || choice.providerID !== from.providerID || choice.modelID !== from.modelID) return;
    const next = { ...choice, providerID: to.providerID, modelID: to.modelID };
    this.mutate(s => ({
      prefs: { ...s.prefs, modelChoice: { ...s.prefs.modelChoice, [key]: next } },
      ...(s.activeSessionId === sessionID && s.directory === directory
        ? { ui: { ...s.ui, toast: `Модель чата обновлена: ${this.modelInfo(to.providerID, to.modelID)?.name ?? to.modelID}.` } }
        : {}),
    }));
    // No model-selection revision, submission or agent message is changed here.
    this.persistPrefs();
  }

  private commitModelChoice(providerID: string, modelID: string, variant?: string | null, automaticBrowser = false): void {
    const choice={providerID,modelID,variant:variant??null};
    const revision = this.activeSession()?.model?.selectionRevision;
    if (!this.state.activeSessionId) this.newDraftModel=choice;
    const engine = this.engineIdFor();
    const dir = this.isProjectless() ? "@chats" : (this.state.directory ?? "");
    const key = modelScope(
      engine,
      this.state.activeSessionId
        ? `session:${this.state.activeSessionId}`
        : dir || "*",
    );
    const profileKey = this.state.activeSessionId ? browserTaskKey(this.state.prefs.workspaceKey ?? this.state.prefs.endpoint, engine, this.state.activeSessionId) : null;
    this.mutate((s) => ({
      prefs: {
        ...s.prefs,
        ...(revision ? {modelChoiceRevision:{...s.prefs.modelChoiceRevision,[key]:revision}} : {}),
        browserTasks: !automaticBrowser && profileKey && s.prefs.browserTasks?.[profileKey]
          ? { ...s.prefs.browserTasks, [profileKey]: { ...s.prefs.browserTasks[profileKey], appliedVariant: null } }
          : s.prefs.browserTasks,
        modelChoice: {
          ...s.prefs.modelChoice,
          [key]: choice,
        },
      },
    }));
    this.persistPrefs();
  }

  /** Explicit selection in this session wins, without changing other sessions. */
  getAgentChoice(): string | null {
    const dir = this.isProjectless() ? "@chats" : (this.state.directory ?? "*");
    const sessionId = this.state.activeSessionId;
    if (sessionId) {
      const selected = this.state.prefs.agentChoice[`session:${sessionId}`];
      if (selected) return selected;
      const active = this.activeSession()?.agent;
      if (active) return active;
    }
    const explicit =
      this.state.prefs.agentChoice[dir] ?? this.state.prefs.agentChoice["*"];
    if (explicit) return explicit;
    if (this.state.configDefaultAgent) return this.state.configDefaultAgent;
    return this.primaryAgentNames()[0] ?? null;
  }

  setAgentOverride(dir: string, name: string): void {
    const key = this.state.activeSessionId
      ? `session:${this.state.activeSessionId}`
      : this.isProjectless() ? "@chats" : dir || "*";
    this.mutate((s) => ({
      prefs: {
        ...s.prefs,
        agentChoice: { ...s.prefs.agentChoice, [key]: name },
      },
    }));
    this.persistPrefs();
  }

  private modelCatalogueWait: { backend: RuntimeBackend; generation: number; promise: Promise<void> } | null = null;
  /** One bounded response after background discovery, so a missed startup SSE
   * cannot leave the menu checking forever. No polling or navigation wait. */
  private settleModelCatalog(backend: RuntimeBackend): Promise<void> {
    if (this.modelCatalogueWait?.backend === backend && this.modelCatalogueWait.generation === this.connectionGeneration) return this.modelCatalogueWait.promise;
    const generation = this.connectionGeneration, signal = this.globalAbort?.signal;
    const promise = backend.client.providersSettled(signal).then(providers => {
      if (generation !== this.connectionGeneration || backend !== this.runtime || signal?.aborted) return;
      this.mutate({ providers: providers.all ?? [], connectedProviderIds: providers.connected ?? [], providerDefaults: providers.default ?? null, modelCatalogChecking: providers.checking === true });
    }).catch(() => {
      if (generation === this.connectionGeneration && backend === this.runtime && !signal?.aborted)
        this.mutate({ modelCatalogChecking: false });
    }).finally(() => { if (this.modelCatalogueWait?.promise === promise) this.modelCatalogueWait = null; });
    this.modelCatalogueWait = { backend, generation, promise }; return promise;
  }

  connectedProvidersWithModels(): ProviderInfo[] {
    return this.state.providers.filter((p) =>
      this.state.connectedProviderIds.includes(p.id),
    );
  }

  configuredProvidersWithModels(): ProviderInfo[] {
    return this.state.providers.filter(p => p.source === "config" || this.state.connectedProviderIds.includes(p.id));
  }

  async refreshModelCatalog(): Promise<void> {
    const gen = this.directoryGeneration, backend = this.backend;
    // An explicit refresh is also a Hub-catalog refresh in primary mode. It
    // fixes devices that connected while the Hub catalog was temporarily empty.
    if (hubModelsState(this.state.prefs).mode === "hub") await this.ensureHubModels(true);
    // The runtime re-reads models.json and provider discovery, then reports per-provider errors.
    const discovery = backend.client.refreshProviders(true).then(async ({ errors }) => {
      const prov = await backend.providers(undefined);
      if (gen === this.directoryGeneration && backend === this.backend) {
        // A rescan with errors must not shrink the usable catalog: a provider
        // that failed to re-read keeps its previous entry, so a saved chat model
        // is never silently replaced by chooseModel's fallback on the next send.
        const all = prov.all ?? [];
        const kept = errors.length ? this.state.providers.filter(p => !all.some(n => n.id === p.id)) : [];
        const connected = [...new Set([...(prov.connected ?? []), ...this.state.connectedProviderIds.filter(id => kept.some(p => p.id === id))])];
        this.mutate({ providers: [...all, ...kept], connectedProviderIds: connected, providerDefaults: prov.default ?? null, modelCatalogChecking: prov.checking === true });
        if (prov.checking) void this.settleModelCatalog(backend);
      }
      if (errors.length) throw new Error(errors.join("\n"));
    });
    const results = await Promise.allSettled([discovery, modelServices.refreshAll()]);
    const failures = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    if (failures.length) throw new Error(failures.map(r => errText(r.reason)).join("\n"));
  }

  syncModelServiceCatalogs(): void {
    const services = modelServices.configuredServices();
    if (JSON.stringify(services) === JSON.stringify(this.state.prefs.modelServices ?? [])) return;
    this.mutate(s => ({ prefs: { ...s.prefs, modelServices: services } }));
    this.persistPrefs();
  }

  /** Latest observed activity for sidebar ordering. Stored session time alone
   * is stale during a running turn, so live events and status changes count. */
  sessionActivityAt(id: string): number {
    // Use the stable turn boundary, never the last streamed delta: sorting on
    // every token made Recent rows swap under the pointer.
    const slot = this.state.chat.sessions[id]?.orderAt ?? 0;
    const observed = this.statusObservedAt.get(id) ?? 0;
    const session = this.activitySessions.get(id) ?? this.state.sessions.find(x => x.id === id)
      ?? this.state.recentSessionList.sessions.find(x => x.id === id);
    return Math.max(slot, observed, session?.time.updated ?? 0);
  }
  /** Stable subscription key: a new event or status change rerenders the sidebar,
   * while unrelated state updates keep the previous shallow snapshot. */
  activityOrderSignature(): string {
    const entries: string[] = [];
    for (const [id, slot] of Object.entries(this.state.chat.sessions))
      entries.push(id + ":" + Math.floor((slot.orderAt ?? 0) / 1_000));
    for (const [id, at] of this.statusObservedAt)
      entries.push(id + ":s:" + Math.floor(at / 1_000));
    return entries.sort().join("|");
  }

  modelInfo(providerID: string, modelID: string): ModelInfo | null {
    return (
      this.state.providers.find((p) => p.id === providerID)?.models[modelID] ??
      null
    );
  }

  // ---------- drafts ----------

  getDraft(): string {
    return (
      this.state.prefs.drafts[
        draftKey(this.state.activeSessionId, this.state.directory)
      ] ?? ""
    );
  }

  draftWasDictated(text: string): boolean {
    const key = draftKey(this.state.activeSessionId, this.state.directory);
    const prefs = this.state.prefs;
    return text === (prefs.drafts[key] ?? "") && (prefs.dictationOrigins?.[key]?.length ?? 0) > 0;
  }

  setDraft(text: string): void {
    const key = draftKey(this.state.activeSessionId, this.state.directory);
    this.mutate((s) => ({
      prefs: { ...s.prefs, drafts: { ...s.prefs.drafts, [key]: text } },
    }));
    this.persistPrefs();
    // Live plugin surface: this text is pending local state over the shared runtime draft CAS.
    activePluginUi.localChanged();
  }

  /** Question/interaction inputs are durable and separate from the prompt. */
  setInputDraft(key: string, text: string, workspace = this.state.prefs.workspaceKey ?? this.state.prefs.endpoint): void {
    this.mutate(s => {
      if ((s.prefs.workspaceKey ?? s.prefs.endpoint) === workspace)
        return { prefs: { ...s.prefs, drafts: { ...s.prefs.drafts, [key]: text } } };
      const old = s.prefs.endpointState?.[workspace];
      return { prefs: { ...s.prefs, endpointState: { ...s.prefs.endpointState, [workspace]: { ...old, drafts: { ...old?.drafts, [key]: text } } } } };
    });
    this.persistPrefs();
  }

  /** Draft of a specific chat (the plugin draft CAS bridge targets one chat, not "whatever is selected"). */
  draftFor(sessionId: string, directory: string): string {
    return this.state.prefs.drafts[draftKey(sessionId, directory)] ?? "";
  }
  /** Canonical text adopted from the runtime draft; not echoed back as a local edit. */
  /** Remote deliveries already inserted into a draft; bounded like other prefs. */
  markRemotePastes(ids: string[]): void {
    if (!ids.length) return;
    const seen = [...this.state.prefs.pastesSeen, ...ids].slice(-200);
    this.mutate((s) => ({ prefs: { ...s.prefs, pastesSeen: seen } }));
    this.persistPrefs();
  }

  /** Typing aids live in prefs: they must survive restarts and be off by default. */
  setTyping(patch: Partial<TypingPrefs>): void {
    this.mutate((s) => ({ prefs: { ...s.prefs, typing: { ...s.prefs.typing, ...patch } } }));
    this.persistPrefs();
  }

  setDraftFor(sessionId: string, directory: string, text: string): void {
    const key = draftKey(sessionId, directory);
    if ((this.state.prefs.drafts[key] ?? "") === text) return;
    this.mutate((s) => ({ prefs: { ...s.prefs, drafts: { ...s.prefs.drafts, [key]: text } } }));
    this.persistPrefs();
  }

  async removeDraftAttachment(id: string): Promise<void> {
    if (this.state.ui.sending) return;
    const scope = attachmentScope(this.state.prefs.workspaceKey ?? this.state.prefs.endpoint, this.state.directory, this.state.activeSessionId);
    await attachmentDrafts.remove(scope, [id]);
    if (scope === attachmentScope(this.state.prefs.workspaceKey ?? this.state.prefs.endpoint, this.state.directory, this.state.activeSessionId))
      this.patchUi({sendError: null});
  }

  /** ZIPs are copied next to the runtime: locally, or over SSH to the runtime's host. */
  private archiveStager(backend: AgentBackend): ArchiveStager {
    const host = this.currentHost(), endpoint = backend.endpoint;
    let paths: ReturnType<AgentBackend['paths']> | undefined;
    return async (file, signal) => stageArchive(file, {serverHome: (await (paths ??= backend.paths())).home,
      sshTarget: host?.target, endpoint}, signal);
  }

  /**
   * Draft files → prompt parts for the runtime. The Pi SDK accepts text and
   * images only, so PDF/audio/video are converted (text extraction, speech
   * recognition) exactly as for a direct send; used by both send and queue.
   */
  private prepareRuntimeAttachments(
    files: DraftAttachment[], modelInfo: ModelInfo, backend: AgentBackend, signal: AbortSignal,
    onProgress: (label: string) => void = () => {}, referenceImages = isNative() && !this.currentHost(),
  ): Promise<PromptRequest["parts"]> {
    const info = { ...modelInfo, capabilities: { ...modelInfo.capabilities, input: { ...modelInfo.capabilities?.input, pdf: false, audio: false, video: false } } } as ModelInfo;
    return prepareAttachments(files, info, this.state.prefs.helperEndpoint ?? DEFAULT_HELPER_ENDPOINT,
      this.state.prefs.asr ?? { endpoint: "", model: "", language: "" }, signal, onProgress, this.archiveStager(backend),
      // Отказ «не видит» обязан назвать, на что переключаться, — из реального каталога.
      { imageReferences: referenceImages, blindNote: seeingAlternativeNote(this.state.providers), modules:this.state.prefs.fileModules });
  }

  /** Editing preserves the original conversation and never starts inference implicitly. */
  async prepareEditedBranch(messageID: string, text: string): Promise<void> {
    if (this.editBranchBusy) throw new Error("Ветка уже создаётся.");
    if (!this.conversation().capabilities.fork)
      throw new Error("Этот агент не поддерживает ветвление разговора.");
    const id = this.state.activeSessionId, directory = this.state.directory, engine = this.engineIdFor(), backend = this.engine(engine);
    const generation = this.connectionGeneration, directoryGeneration = this.directoryGeneration;
    const message = id ? this.state.chat.sessions[id]?.messages[messageID] : undefined;
    if (!id || !directory || !text.trim() || message?.role !== "user" || !this.engineReady(engine))
      throw new Error("Откройте исходное сообщение и проверьте подключение.");
    const parts = this.state.chat.sessions[id]?.partsByMessage[messageID] ?? [];
    if (attachmentParts(parts.map(p => this.state.chat.sessions[id].parts[p]).filter((p): p is MessagePart => !!p)).length)
      throw new Error("Сообщение содержит вложения. Отправьте уточнение новым сообщением, чтобы сохранить их.");
    const model = this.getModelChoice(), agent = this.getAgentChoice();
    const current = () => backend === this.engine(engine) && generation === this.connectionGeneration &&
      directoryGeneration === this.directoryGeneration && this.state.activeSessionId === id;
    this.editBranchBusy = true;
    try {
      const [source, statuses, permissions, questions] = await Promise.all([
        backend.getSession(id, directory), backend.sessionStatuses(directory),
        backend.pendingPermissions(directory), backend.pendingQuestions(directory),
      ]);
      if (!current()) throw new Error("Выбран другой чат. Вернитесь к сообщению, чтобы повторить.");
      if (source.directory !== directory || source.time.archived || source.parentID)
        throw new Error("Исходная сессия больше недоступна для редактирования.");
      if ((statuses[id] && statuses[id].type !== "idle") || permissions.some(p => p.sessionID === id) || questions.some(q => q.sessionID === id))
        throw new Error("Дождитесь завершения задачи или ответьте на её вопрос.");
      const fork = await backend.forkSession(id, directory, messageID);
      // The runtime fork ends before the selected message; permission rules are copied explicitly.
      const branch = await backend.updateSession(fork.id, {
        title: `${source.title} · правка`, permission: source.permission ?? [],
      }, directory);
      if (backend !== this.engine(engine) || generation !== this.connectionGeneration)
        throw new Error("Подключение изменилось. Ветка сохранена у исходного агента; сообщение не отправлено.");
      this.rememberActivitySession(branch);
      this.updateSidebarSession(branch);
      this.mutate(s => ({ sessions: s.directory === directory ? [...s.sessions.filter(x => x.id !== branch.id), branch] : s.sessions, prefs: { ...s.prefs,
        drafts: { ...s.prefs.drafts, [branch.id]: text },
        modelChoice: { ...s.prefs.modelChoice, ...(model ? { [modelScope(engine, `session:${branch.id}`)]: model } : {}) },
        agentChoice: { ...s.prefs.agentChoice, ...(agent ? { [`session:${branch.id}`]: agent } : {}) },
      } }));
      this.persistPrefs();
      if (current()) {
        await this.selectSession(branch.id);
        this.patchUi({ toast: "Правка в черновике новой ветки. Проверьте её и нажмите «Отправить»." });
      } else this.patchUi({ toast: "Новая ветка с черновиком сохранена. Сообщение ещё не отправлено." });
    } finally { this.editBranchBusy = false; }
  }

  // ---------- execution ----------

  // Scheduled prompts are dispatched by the runtime's scheduler (durable, with
  // its own preflight); the UI only lists and edits them through `taskScheduler()`.

  async sendPrompt(text: string, attachments: DraftAttachment[] = [], onProgress: (label: string) => void = () => {}): Promise<boolean> {
    const routeChoice=this.getModelChoice();
    if(routeChoice && this.state.activeSessionId && !this.currentHost() && !this.isRunning() && modelServices.mismatch(routeChoice.providerID,routeChoice.modelID,this.engineIdFor()))return false;
    if(routeChoice && isSwitching(modelServices.statusFor(routeChoice.providerID,routeChoice.modelID,this.state.activeSessionId??`@draft:${this.state.directory}`,this.engineIdFor()))) return false;
    if (
      !this.engineReady() ||
      !!this.state.connection.statusError ||
      (!text.trim() && !attachments.length) ||
      this.state.ui.sending ||
      this.state.ui.workspacePreparing ||
      this.state.ui.runtimeLoading
    )
      return false;
    if (this.compactLocks.has(this.state.activeSessionId ?? "") || this.modelTransitionLocks.has(this.state.activeSessionId ?? "")) {
      this.patchUi({ sendError: "Дождитесь завершения сжатия контекста. Черновик сохранён." });
      return false;
    }
    if (this.isLegacySession(this.state.activeSessionId)) {
      // Imported archives are read-only; the old prompts are never replayed.
      this.patchUi({ sendError: "Этот чат доступен только для чтения. Нажмите «Продолжить чат», чтобы работать с его контекстом. Черновик сохранён." });
      return false;
    }
    const dictated = this.draftWasDictated(text);
    const initialScope = attachmentScope(this.state.prefs.workspaceKey ?? this.state.prefs.endpoint, this.state.directory, this.state.activeSessionId);
    if (!this.state.directory && !(await this.ensureChatWorkspace()))
      return false;
    const directory = this.state.directory;
    if (
      !directory ||
      (!text.trim() && !attachments.length) ||
      this.state.ui.sending ||
      this.accessChanging
    )
      return false;
    // Capture the full request identity before any await: it must never be re-read after
    // the user switched project/session mid-flight (R3), and the draft slot is revision-bound (R5).
    const preparationStarted = Date.now();
    const gen = this.directoryGeneration;
    const endpoint = this.backend.endpoint;
    // The engine is resolved once, from the chat being composed: a folder switch
    // mid-flight must not redirect an accepted prompt to a different agent.
    const engineId = this.engineIdFor();
    const backend = this.engine(engineId);
    // Original image files are staged on this computer, so references only work for the local runtime.
    const referenceImages = isNative() && !this.currentHost();
    const selected = this.state.activeSessionId;
    const sentAtStatus = this.statusSequence;
    const status = selected ? this.activityStatus(selected) : null;
    if (status?.type === "busy" || status?.type === "retry") return false;
    const slotKey = draftKey(this.state.activeSessionId, directory);
    const initialModel = this.getModelChoice(engineId);
    if (!initialModel) {
      this.patchUi({ sendError: "Нет доступной модели. Откройте «Настройки → Модели» и подключите провайдера." });
      return false;
    }
    const agent = this.getAgentChoice();
    const trimmed = text.trim() || "Проанализируй приложенные файлы.";
    let model: ModelChoice = initialModel;
    let modelInfo = this.modelInfo(model.providerID, model.modelID);
    if (attachments.length && !this.conversation().capabilities.attachments) {
      this.patchUi({ sendError: "Этот агент не принимает вложения." });
      return false;
    }
    if (attachments.length && !modelInfo) { this.patchUi({ sendError: "Выбранная модель больше не доступна." }); return false; }
    let scope = attachmentScope(this.state.prefs.workspaceKey ?? this.state.prefs.endpoint, directory, selected);
    const operation = this.beginSending();
    const sameContext = () =>
      this.submissions.owns(operation) &&
      this.engineStillActive(backend) &&
      gen === this.directoryGeneration &&
      this.state.directory === directory &&
      this.backend.endpoint === endpoint;
    let sessionId = this.state.activeSessionId;
    try {
      // A sleeping Desktop may have missed the phone's session.updated. Read
      // the scoped record before preparing attachments or acquiring a GPU.
      if (selected && backend.supportsSelectionRevision) {
        const fresh = await backend.getSession(selected, directory, operation.signal);
        if (!sameContext() || this.state.activeSessionId !== selected) return false;
        if (fresh.id !== selected || fresh.directory !== directory) throw new Error('Не удалось подтвердить модель этого чата.');
        if ((fresh.model?.selectionRevision ?? 0) > (this.activeSession()?.model?.selectionRevision ?? 0)) {
          this.activitySessions.set(selected, fresh);
          this.mutate(s => ({sessions:s.sessions.map(item => item.id === selected ? {...item,model:fresh.model} : item)}));
        }
        const confirmed = this.getModelChoice(engineId);
        if (!confirmed) throw new Error('Не удалось подтвердить модель этого чата.');
        model = confirmed;
        modelInfo = this.modelInfo(model.providerID, model.modelID);
        if (attachments.length && !modelInfo) throw new Error('Выбранная модель больше не доступна.');
        if (!this.currentHost() && modelServices.mismatch(model.providerID,model.modelID,engineId)) return false;
      }
      const expectedSelectionRevision = selected && backend.supportsSelectionRevision ? this.activeSession()?.model?.selectionRevision ?? 0 : undefined;
      if (attachments.length) attachments = await attachmentDrafts.selected(initialScope, attachments.map(file => file.id));
      if (!text.trim() && !attachments.length) return false;
      // Context fit and Hub readiness are the runtime worker's gate at delivery;
      // only a local (non-Hub) model service is switched right before this send.
      await untilAborted(modelServices.ensureLocal(model.providerID, model.modelID, engineId, {signal: operation.signal}), operation.signal);
      if (!sameContext() || this.state.activeSessionId !== selected) return false;
      if (attachments.length && scope !== initialScope) await attachmentDrafts.move(initialScope, scope);
      // Do not submit the first prompt before its directory's MCP is attached.
      if (isNative() && isLocalComputer(this.state.prefs.endpoint, !!this.currentHost()) && browserEnabled(this.state.prefs)) {
        onProgress("Подключение браузерных инструментов…");
        await this.configureBrowser(browserSetupSnapshot().phase === "error");

        if (browserSetupSnapshot().phase === "error") throw new Error(browserSetupSnapshot().error || "Браузер не подключён.");
        if (!sameContext() || this.state.activeSessionId !== selected) return false;
      }
      const parts = attachments.length && modelInfo
        ? await this.prepareRuntimeAttachments(attachments, modelInfo, backend, operation.signal, onProgress, referenceImages)
        : [];
      if (!sameContext() || this.state.activeSessionId !== selected)
        throw new Error("Чат изменился во время подготовки вложений. Вложения остались в черновике.");
      if (!sessionId) {
        const created = await backend.createSession({
          directory,
          title: trimmed.slice(0, 60),
          permission: accessRules(this.state.prefs.newAccess ?? "full"),
          model: { id: model.modelID, providerID: model.providerID, variant: model.variant ?? undefined },
        });
        if (!sameContext() || this.state.activeSessionId !== selected)
          return false; // selection changed during creation
        sessionId = created.id;
        operation.sessionID = created.id;
        this.rememberActivitySession(created);
        this.mutate((s) => {
          const drafts = { ...s.prefs.drafts };
          let dictationOrigins = s.prefs.dictationOrigins;
          if (drafts[slotKey] !== undefined) {
            drafts[created.id] = drafts[slotKey]; delete drafts[slotKey];
            if (dictationOrigins?.[slotKey]) dictationOrigins = setDraftOrigin(
              setDraftOrigin(dictationOrigins, created.id, dictationOrigins[slotKey]), slotKey, []);
          }
          return {
            sessions: [created, ...s.sessions.filter((x) => x.id !== created.id)],
            activeSessionId: created.id,
            prefs: {
              ...s.prefs,
              drafts,
              dictationOrigins,
              lastSessionByDir: {
                ...s.prefs.lastSessionByDir,
                [directory]: created.id,
              },
            },
          };
        });
        this.persistPrefs();
        if (attachments.length) {
          const nextScope = attachmentScope(this.state.prefs.workspaceKey ?? this.state.prefs.endpoint, directory, created.id);
          await attachmentDrafts.move(scope, nextScope);
          scope = nextScope;
        }
      }
      if (!sameContext() || this.state.activeSessionId !== sessionId) return false;
      const target = sessionId;
      // No UI execution lease: the runtime dispatcher discovers the Hub route
      // and holds the whole-turn lease for the exact model it uses.
      if (!sameContext() || operation.signal.aborted || this.state.activeSessionId !== target) return false;
      const messageID = newMessageId();
      const dispatchAt = Date.now();
      // The stable command id is also the timing key: the runtime ledger reuses it on a lost ACK.
      (this.state.chat.sessions[target] ??= emptySessionChat()).pendingTiming = {
        messageID, dispatchAt,
        preparationMs: dispatchAt - preparationStarted, queueMs: 0,
      };
      const ledger = this.state.runtime?.hostId;
      await operationJournal.dispatch({ id: messageID, workspace: this.state.prefs.workspaceKey ?? endpoint, engine: engineId, sessionId: target, directory, source: "manual", sourceId: null, text: trimmed, model: `${model.providerID}/${model.modelID}`, attachments: attachments.length ? { scope, files: attachments.map(({id,name,mime,size}) => ({id,name,mime,size})) } : null,
        ...(ledger ? { authority: `runtime:${ledger}` } : {}) },
        () => sameContext() && this.state.activeSessionId === target && !operation.signal.aborted, async () => {
      await stageImagePromptContext({engine:engineId,sessionId:target,directory,messageId:messageID,parts,supportsVision:!!modelInfo?.capabilities?.input?.image,
        local:referenceImages});
      if (!sameContext() || operation.signal.aborted) throw new NotDispatched("Отправка отменена.");
      this.submissions.dispatched(operation);
      await backend.prompt(target, directory, {
        messageID, expectedSelectionRevision,
        model: { providerID: model.providerID, modelID: model.modelID },
        agent: agent ?? undefined,
        variant: model.variant ?? undefined,
        // Only the user's own parts: the runtime appends the app policy blocks
        // (language, tool workflow, schedules, workshop) to every turn's system
        // prompt, so repeating them in a fresh user message duplicated them.
        parts: [{ type: "text", text: trimmed, ...(dictated ? { metadata: { enkiDictated: true } } : {}) }, ...imagePromptParts(parts,!!modelInfo?.capabilities?.input?.image,referenceImages)],
      });
      });
      if (attachments.length) {
        try { await attachmentDrafts.remove(scope, attachments.map(file => file.id)); }
        catch { if (sameContext()) this.patchUi({ toast: "Запрос отправлен, но вложения не удалось убрать из черновика. Удалите их вручную перед следующим запросом." }); }
      }
      if (!sameContext()) return true;
      // Accepted: clear only the exact draft revision we submitted, in its original slot.
      // Anything typed while awaiting acknowledgement stays untouched (R5).
      this.mutate((s) => {
        const drafts = { ...s.prefs.drafts };
        if (drafts[slotKey] === text) delete drafts[slotKey];
        if (!selected && drafts[target] === text) delete drafts[target];
        if (
          this.isProjectlessDirectory(directory) &&
          drafts[draftKey(null, null)] === text
        )
          delete drafts[draftKey(null, null)];
        const prev = s.chat.sessions[target] ?? emptySessionChat();
        const chat: ChatRootState = {
          ...s.chat,
          sessions: {
            ...s.chat.sessions,
            [target]: {
              ...prev,
              status:
                (this.statusVersions.get(target) ?? 0) > sentAtStatus
                  ? prev.status
                  : { type: "busy" },
            },
          },
        };
        return { prefs: { ...s.prefs, drafts }, chat };
      });
      this.persistPrefs();
      // The cleared composer text is a normal local edit over the shared runtime draft.
      activePluginUi.localChanged();
      return true;
    } catch (e) {
      // Ambiguous outcome: never auto-resend. The draft was never cleared, so the user decides.
      if (sameContext() && this.state.activeSessionId === sessionId) this.patchUi({ sendError: errText(e) });
      return false;
    } finally {
      if (this.finishSending(operation)) onProgress("");
    }
  }

  /** Pagination uses the server-provided opaque X-Next-Cursor, never a message ID. */
  async loadOlderMessages(sessionId: string): Promise<void> {
    const directory = this.state.directory;
    if (!directory || this.state.ui.historyLoading) return;
    const cursor = this.state.historyCursors[sessionId];
    if (!cursor) return;
    const gen = this.directoryGeneration;
    this.patchUi({ historyLoading: true, historyError: null });
    try {
      const { messages, before } = await this.engine(
        this.engineIdFor(sessionId, directory),
      ).messages(sessionId, {
        directory,
        limit: 200,
        before: cursor,
      });
      if (
        gen !== this.directoryGeneration ||
        this.state.activeSessionId !== sessionId
      )
        return;
      this.mutate((s) => {
        const chat: ChatRootState = {
          ...s.chat,
          sessions: { ...s.chat.sessions },
        };
        prependHistory(chat, sessionId, messages);
        return {
          chat,
          historyCursors: { ...s.historyCursors, [sessionId]: before ?? null },
          olderExhausted: {
            ...s.olderExhausted,
            [sessionId]: !before || before === cursor,
          },
        };
      });
    } catch (e) {
      if (gen === this.directoryGeneration)
        this.patchUi({ historyError: errText(e) });
    } finally {
      if (gen === this.directoryGeneration)
        this.patchUi({ historyLoading: false });
    }
  }

  /** Remembers which shell this app created per project, so we never hijack a foreign PTY. */
  setPtyId(directory: string, id: string | null): void {
    this.mutate((s) => {
      const ptyIds = { ...s.prefs.ptyIds };
      if (id) ptyIds[directory] = id;
      else delete ptyIds[directory];
      return { prefs: { ...s.prefs, ptyIds } };
    });
    this.persistPrefs();
  }

  async stopSession(sessionId: string): Promise<void> {
    // Local fence: a send still being prepared here never reaches the runtime.
    if (this.submissions.cancel(sessionId)) this.patchUi({ sending: false });
    // Abort is directory-scoped: a session started in another project must be
    // stopped with *its* directory, not whichever project is open right now.
    const directory =
      this.activityDirectories.get(sessionId) ?? this.state.directory;
    if (!directory) return;
    try {
      // Runtime Stop: disarms the queue, withdraws gated work and dialogs, aborts the turn.
      await this.backend.abort(sessionId, directory);
      void this.promptQueue.refresh(sessionId, directory).catch(() => {});
    } catch (e) {
      this.patchUi({ toast: `Не удалось остановить: ${errText(e)}` });
    }
  }
  cancelPreparation(): void {
    if (this.submissions.cancelPreparing()) this.patchUi({ sending: false });
  }

  async compactSession(sessionId: string, action: 'compact' | 'context.reset' = 'compact'): Promise<void> {
    const directory = this.state.directory;
    const reset = action === 'context.reset';
    if (
      !directory ||
      sessionId !== this.state.activeSessionId ||
      this.state.ui.sending ||
      !this.conversation().capabilities.compaction ||
      this.isRunning(sessionId) ||
      this.compactLocks.has(sessionId) || this.modelTransitionLocks.has(sessionId)
    )
      return;
    this.compactLocks.add(sessionId);
    const generation = this.connectionGeneration;
    try {
      const backend = this.conversation();
      if (generation !== this.connectionGeneration || directory !== this.state.directory || sessionId !== this.state.activeSessionId
        || this.isRunning(sessionId) || this.state.ui.sending)
        throw new Error("Состояние сессии изменилось; сжатие отменено.");
      // Manual compaction is a CURRENT-model runtime operation: no payload model
      // (the runtime refuses a different one) and no UI Hub lease; the
      // dispatcher leases the model the SDK actually summarizes with.
      const base = { id: `${action}-${crypto.randomUUID()}`, sessionID: sessionId, directory };
      this.patchUi({ toast: reset ? 'Сбрасываю контекст…' : 'Запускаю сжатие контекста…' });
      const receipt = await backend.submit(reset
        ? { ...base, kind: 'context.reset', payload: { confirmed: true } }
        : { ...base, kind: 'compact', payload: {} });
      if (['failed', 'cancelled', 'uncertain'].includes(receipt.state)) throw new Error(receipt.error || 'Результат не подтверждён.');
    } catch (e) {
      if (generation === this.connectionGeneration && directory === this.state.directory && sessionId === this.state.activeSessionId)
        this.patchUi({ toast: `Не удалось ${reset ? 'сбросить' : 'сжать'} контекст: ${errText(e)}` });
    } finally {
      this.compactLocks.delete(sessionId);
    }
  }

  isRunning(id = this.state.activeSessionId): boolean {
    const status = id ? this.activityStatus(id) : null;
    return status?.type === "busy" || status?.type === "retry";
  }

  contextInfo() {
    const choice = this.getModelChoice();
    const chat = this.state.activeSessionId
      ? this.state.chat.sessions[this.state.activeSessionId]
      : undefined;
    return contextUsage(
      chat,
      choice && this.modelInfo(choice.providerID, choice.modelID),
      this.state.compaction,
    );
  }

  getAccessMode() {
    const session = this.activeSession();
    return session
      ? accessMode(session.permission)
      : (this.state.prefs.newAccess ?? "full");
  }
  /** Access may change while idle, or while the turn is PARKED on a tool
   * permission: the runtime then re-decides that waiting call once by the new
   * rules (PATCH /sessions/:id), so "full access" does not ask again. A turn that
   * is streaming keeps its access until it stops. */
  accessChangeAllowed(): boolean {
    if (this.state.ui.sending || this.accessChanging) return false;
    const id = this.state.activeSessionId;
    const status = id ? this.activityStatus(id)?.type : undefined;
    if (status !== "busy" && status !== "retry" && status !== "waiting") return true;
    return !!id && this.pendingInteraction(id).permissions.length > 0 && !this.isLegacySession(id);
  }

  /** Remember the owner's own decision about computer control. */
  markComputerOwner(enabled: boolean): void {
    this.mutate((s) => ({ prefs: { ...s.prefs, computerEnabledByOwner: enabled } }));
    this.persistPrefs();
  }

  markComputerChecked(version: string): void {
    if (this.state.prefs.computerCheckedVersion === version) return;
    this.mutate((s) => ({ prefs: { ...s.prefs, computerCheckedVersion: version } }));
    this.persistPrefs();
  }

  /** A project's own name: the owner can rename it without moving the folder. */
  projectDisplayName(directory: string): string {
    const custom = this.state.prefs.projectNames?.[directory]?.trim();
    const parts = directory.split("/").filter(Boolean);
    return custom || parts[parts.length - 1] || directory;
  }

  renameProject(directory: string, name: string): void {
    const clean = name.replace(/\s+/g, " ").trim().slice(0, 120);
    const next = { ...(this.state.prefs.projectNames ?? {}) };
    if (clean) next[directory] = clean; else delete next[directory];
    this.mutate(s => ({ prefs: { ...s.prefs, projectNames: next } }));
    this.persistPrefs();
  }

  /** Play the sound assigned to a notification event (bundled or the owner's file). */
  playEventSound(event: SoundEvent): void {
    void playSoundSource(resolveEventSound(this.state.prefs.sounds, event)).catch(() => {});
  }

  /** Assign a sound (or none) to a notification event. */
  setEventSound(event: SoundEvent, sound: string): void {
    this.mutate(s => ({ prefs: { ...s.prefs, sounds: { ...s.prefs.sounds, [event]: sound } } }));
    this.persistPrefs();
  }

  async setAccessMode(mode: AccessMode) {
    if (!this.accessChangeAllowed()) {
      this.patchUi({ toast: "Остановите ответ, чтобы изменить режим доступа." });
      return;
    }
    const id = this.state.activeSessionId,
      directory = this.state.directory,
      backend = this.conversation(), generation = this.connectionGeneration;
    if (!id) {
      this.mutate((s) => ({ prefs: { ...s.prefs, newAccess: mode } }));
      this.persistPrefs();
      return;
    }
    this.accessChanging = true;
    try {
      const updated = await backend.updateSession(
        id,
        { permission: accessRules(mode) },
        directory,
      );
      if (generation === this.connectionGeneration && this.engineStillActive(backend) && directory === this.state.directory) {
        this.rememberActivitySession(updated);
        this.mutate((s) => ({
          sessions: s.sessions.map((x) => (x.id === id ? updated : x)),
        }));
        if (directory) await this.refreshPermissionSnapshot(backend, generation, directory);
      }
    } catch (e) {
      this.patchUi({ toast: `Не удалось изменить доступ: ${errText(e)}` });
    } finally {
      this.accessChanging = false;
    }
  }

  async revokeAccessGrants() {
    const id = this.state.activeSessionId, directory = this.state.directory, backend = this.runtime;
    const generation = this.connectionGeneration;
    if (!id || !directory || !backend) return;
    const current = () => generation === this.connectionGeneration && id === this.state.activeSessionId && directory === this.state.directory;
    try {
      const { revoked } = await backend.client.revokeAccessGrants(id, directory);
      if (current()) this.patchUi({ toast: revoked ? `Отозвано разрешений: ${revoked}` : "В этом чате нет запомненных разрешений." });
    } catch (error) {
      if (current()) this.patchUi({ toast: `Не удалось отозвать разрешения: ${errText(error)}` });
    }
  }

  setAsr(settings: AsrSettings) {
    this.mutate((s) => ({ prefs: { ...s.prefs, asr: settings } }));
    this.persistPrefs();
  }
  setHubModels(state: HubModelsPrefs, activate = true) {
    const previous = this.state.prefs.hubModels;
    this.mutate((s) => ({ prefs: { ...s.prefs, hubModels: state } }));
    this.persistPrefs();
    if (activate && state.mode === "hub" && previous?.mode !== "hub") {
      this.hubCatalogSync = undefined;
      void this.ensureHubModels(true).catch(() => {});
    }
  }

  private hubCatalogSync?: Promise<void>;
  private hubCatalogPending = false;
  private hubSyncBusy(): boolean {
    return this.state.ui.sending || this.state.ui.workspacePreparing || hasActiveSessions(this.state)
      || Object.keys(this.state.chat.permissions).length > 0 || Object.keys(this.state.chat.questions).length > 0 || !!this.state.ui.agentDialog;
  }
  /** Hub is the primary source: fetch and apply the shared catalog before the first model use. */
  async ensureHubModels(force = false): Promise<void> {
    if (!isNative() || this.currentHost()) return;
    const prefs = hubModelsState(this.state.prefs);
    if (prefs.mode !== "hub") { this.hubCatalogPending = false; return; }
    if (this.state.connection.phase !== "connected") return;
    if (this.hubCatalogSync) {
      await this.hubCatalogSync;
      if (!force) return;
    }
    if (this.hubSyncBusy()) { this.hubCatalogPending = true; return; }
    const task = this.syncHubModels(prefs).finally(() => { if (this.hubCatalogSync === task) this.hubCatalogSync = undefined; });
    this.hubCatalogSync = task;
    await task;
  }
  private async syncHubModels(prefs: HubModelsPrefs): Promise<void> {
    try {
      const catalog = await fetchCatalog();
      if (!catalog || catalog.version === 0 || !Array.isArray(catalog.models)) return;
      const applied = await applyCatalog(catalog, { ...prefs, mode: "hub", enabled: true }, { client: this.client, remote: false }, () => {
        if (this.hubSyncBusy()) throw new CatalogBusyAbort();
      });
      this.hubCatalogPending = false;
      this.setHubModels({ ...prefs, mode: "hub", enabled: true, appliedVersion: catalog.version, appliedOpencode: [], appliedPi: applied.appliedPi }, false);
      // Catalog providers must exist before their Hub credentials can be adopted.
      await this.client.adoptHubCredentials().catch(() => undefined);
      await this.client.refreshProviders().catch(() => undefined);
    } catch (error) {
      if (error instanceof CatalogBusyAbort) { this.hubCatalogPending = true; return; }
      this.hubCatalogPending = false;
      const message = errText(error);
      if (!/Hub не подключён|Hub не настроен|Hub disabled|not connected/i.test(message))
        this.patchUi({ toast: `Hub-каталог моделей: ${message}. Использованы сохранённые настройки.` });
    }
  }
  setModelServices(services: ModelService[]) {
    modelServices.configure(services);
    this.mutate(s => ({ prefs: { ...s.prefs, modelServices: modelServices.configuredServices() } }));
    this.persistPrefs();
  }
  /** Monthly token limit the owner configured for a provider. Absent = unknown. */
  monthlyLimit(provider: string): number | undefined {
    const value = this.state.prefs.monthlyLimits?.[provider];
    return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
  }
  setMonthlyLimit(provider: string, limit: number | undefined): void {
    const next = { ...(this.state.prefs.monthlyLimits ?? {}) };
    if (limit !== undefined && Number.isFinite(limit) && limit > 0) next[provider] = Math.round(limit);
    else delete next[provider];
    this.mutate(s => ({ prefs: { ...s.prefs, monthlyLimits: Object.keys(next).length ? next : undefined } }));
    this.persistPrefs();
  }
  setFileOption(id:import('../attachments/modules').ModuleId, value:boolean) {
    this.mutate(s=>({prefs:{...s.prefs,fileModules:{...s.prefs.fileModules,[id]:value}}}));
    this.persistPrefs();
  }
  setHelperEndpoint(endpoint: string) {
    this.mutate((s) => ({ prefs: { ...s.prefs, helperEndpoint: endpoint } }));
    this.persistPrefs();
  }
  /** Optional ASR corrections must never replace edits or a sent/other chat's draft. */
  refineDictation(workspace: string, key: string, expected: string, replacement: string): boolean {
    const { prefs, activeSessionId, directory, ui } = this.state;
    if (ui.sending || (prefs.workspaceKey ?? prefs.endpoint) !== workspace || draftKey(activeSessionId, directory) !== key
        || (prefs.drafts[key] ?? "") !== expected || expected === replacement) return false;
    this.setDraft(replacement);
    return true;
  }
  /** Dictation is bound to its original draft even if navigation occurs meanwhile. */
  appendDictation(workspace: string, key: string, text: string, receipt?: string) {
    if (receipt && this.state.prefs.dictationReceipts?.includes(receipt)) {
      savePrefs(this.state.prefs);
      if (!flushPrefs()) throw Error("Не удалось сохранить текст диктовки. Звук оставлен для восстановления.");
      return;
    }
    if (!text.trim() && !receipt) return;
    this.mutate((s) => {
      const prefs = receipt ? {...s.prefs,dictationReceipts:[...(s.prefs.dictationReceipts??[]).slice(-1999),receipt]} : s.prefs;
      if ((s.prefs.workspaceKey ?? s.prefs.endpoint) === workspace)
        return {
          prefs: {
            ...prefs,
            dictationOrigins: setDraftOrigin(prefs.dictationOrigins, key,
              appendDictationRange(prefs.dictationOrigins?.[key], s.prefs.drafts[key] ?? "", text)),
            drafts: {
              ...s.prefs.drafts,
              [key]: [s.prefs.drafts[key], text].filter(Boolean).join(" "),
            },
          },
        };
      const old = s.prefs.endpointState?.[workspace];
      return {
        prefs: {
          ...prefs,
          endpointState: {
            ...s.prefs.endpointState,
            [workspace]: {
              ...old,
              dictationOrigins: setDraftOrigin(old?.dictationOrigins, key,
                appendDictationRange(old?.dictationOrigins?.[key], old?.drafts?.[key] ?? "", text)),
              drafts: {
                ...old?.drafts,
                [key]: [old?.drafts?.[key], text].filter(Boolean).join(" "),
              },
            },
          },
        },
      };
    });
    if (receipt) {
      savePrefs(this.state.prefs);
      if (!flushPrefs()) throw Error("Не удалось сохранить текст диктовки. Звук оставлен для восстановления.");
    } else this.persistPrefs();
  }

  // ---------- runtime-owned prompt queue (mirror + user intent only) ----------
  getQueue(id = this.state.activeSessionId): QueuedPrompt[] { return this.promptQueue.getQueue(id); }
  isQueueArmed(id = this.state.activeSessionId): boolean { return this.promptQueue.isQueueArmed(id); }
  queuePausedReason(id = this.state.activeSessionId): string | null { return this.promptQueue.pausedReason(id); }
  /** Text-only enqueue; the runtime stores it durably under a stable id. */
  enqueuePrompt(text: string): Promise<boolean> { return this.promptQueue.enqueueWithAttachments(text, []); }
  enqueueWithAttachments(text: string, files: DraftAttachment[]): Promise<boolean> { return this.promptQueue.enqueueWithAttachments(text, files); }
  reorderQueued(id: string, before: string | null): boolean { return this.promptQueue.reorderQueued(id, before); }
  removeQueued(id: string): Promise<void> { return this.promptQueue.removeQueued(id); }
  releaseQueueHold(id: string): Promise<void> { return this.promptQueue.releaseQueueHold(id); }
  isQueueLocked(): boolean { return this.promptQueue.isQueueLocked(); }
  removeQueuedAttachment(id: string, fileID: string): Promise<void> { return this.promptQueue.removeQueuedAttachment(id, fileID); }
  getQueueEdit() { return this.promptQueue.getQueueEdit(); }
  editKeptFiles() { return this.promptQueue.editKeptFiles(); }
  editQueued(id: string) { return this.promptQueue.editQueued(id); }
  cancelQueueEdit(): Promise<void> { return this.promptQueue.cancelQueueEdit(); }
  applyQueueEdit(text: string, files: DraftAttachment[]): Promise<boolean> { return this.promptQueue.applyQueueEdit(text, files); }
  resumeQueue(useSelectedModel = false): Promise<void> { return this.promptQueue.resumeQueue(useSelectedModel); }
  pauseQueue(): Promise<void> { return this.promptQueue.pauseQueue(); }
  queueRecoveryReason(): string | null { return this.promptQueue.queueRecoveryReason(); }
  queueHasDifferentModel(): boolean { return this.promptQueue.queueHasDifferentModel(); }
  /** Steering without abort: the runtime delivers it at the next boundary of the running turn. */
  steerDraft(text:string,files:DraftAttachment[]):Promise<boolean>{return this.promptQueue.enqueueWithAttachments(text,files,true);}
  steerQueued(id: string): Promise<void> { return this.promptQueue.steerQueued(id); }
  /** An uncertain (lost-ACK) item: the user checked the history and decides; never auto-replayed. */
  acknowledgeQueued(id: string, action: "drop" | "requeue"): Promise<void> { return this.promptQueue.acknowledge(id, action); }
  attentionItems(): {id:string; directory:string; title:string; reason:string}[] {
    const out = new Map<string,{id:string;directory:string;title:string;reason:string}>();
    const add = (id:string, reason:string, directory?:string) => {
      const session = this.activitySessions.get(id) ?? this.state.sessions.find(s=>s.id===id);
      const dir = directory ?? session?.directory;
      if (!dir) return;
      const old=out.get(id);
      out.set(id,{id,directory:dir,title:session?.title ?? id,reason:old?`${old.reason} · ${reason}`:reason});
    };
    for (const [id,chat] of Object.entries(this.state.chat.sessions)) if(chat.lastError) add(id,chat.lastError);
    const pending=new Set([...Object.values(this.state.chat.permissions),...Object.values(this.state.chat.questions)].map(p=>p.sessionID));
    for(const id of pending) add(id,'Требуется ваш ответ');
    for(const d of this.agentDialogs.all()) add(d.sessionID,'Запрос расширения',d.directory);
    for(const [id,queue] of Object.entries(this.state.queues)) {
      const items=queue.items;
      if(items.length&&(!queue.armed||items.some(q=>q.error||q.state==='uncertain')))
        add(id,queue.pausedReason??items.find(q=>q.error)?.error??`В очереди: ${items.length}`,items[0].directory);
    }
    return [...out.values()];
  }
  async openAttentionChat(id:string,directory:string):Promise<void> {
    const workspace=this.state.prefs.workspaceKey??this.state.prefs.endpoint;
    const session=this.activitySessions.get(id)??this.state.sessions.find(s=>s.id===id)
      ?? await this.engine(this.engineIdFor(id,directory)).getSession(id,directory);
    if(workspace!==(this.state.prefs.workspaceKey??this.state.prefs.endpoint))throw Error('Компьютер изменился.');
    if(!session)throw Error('Чат не найден у агента.');
    await this.openChat(session);
  }
  async restoreOperationDraft(record:Operation):Promise<string> {
    if(record.workspace!==(this.state.prefs.workspaceKey??this.state.prefs.endpoint))throw Error('Подключитесь к исходному компьютеру.');
    if(!['prepared','cancelled','refused'].includes(record.state))throw Error('Сначала проверьте доставку.');
    if(this.state.prefs.recoveredOperations?.includes(record.id)){savePrefs(this.state.prefs);if(!flushPrefs())throw Error('Не удалось сохранить черновик.');return 'Запрос уже возвращён в черновик.';}
    const scope=attachmentScope(record.workspace,record.directory,record.sessionId);
    if(record.attachments)await attachmentDrafts.copy(record.attachments.scope,scope,record.attachments.files.map(f=>f.id));
    if(record.workspace!==(this.state.prefs.workspaceKey??this.state.prefs.endpoint))throw Error("Компьютер изменился. Вложения сохранены в исходном чате.");
    const key=draftKey(record.sessionId,record.directory);
    this.mutate(s=>({prefs:{...s.prefs,recoveredOperations:[...(s.prefs.recoveredOperations??[]),record.id],drafts:{...s.prefs.drafts,[key]:s.prefs.drafts?.[key]===record.text ? record.text : [s.prefs.drafts?.[key],record.text].filter(Boolean).join('\n\n')}}}));
    savePrefs(this.state.prefs);if(!flushPrefs())throw Error('Не удалось сохранить черновик.');
    if(record.state==='prepared')await operationJournal.cancelPrepared(record);
    return 'Запрос возвращён в черновик исходного чата. Он не отправлен.';
  }
  async reconcileOperation(record: Operation): Promise<string> {
    const workspace = this.state.prefs.workspaceKey ?? this.state.prefs.endpoint;
    if (workspace !== record.workspace) throw Error("Подключитесь к исходному компьютеру.");
    // Only the exact ledger that received the send can prove anything about
    // it. A record of an older engine (OpenCode / Pi CLI) or of another
    // runtime ledger is checked by positive evidence only (its imported
    // archive); a 404 here then means "unknown", never "not delivered".
    const backend = this.backend;
    const authority = ledgerAuthority(record), here = this.state.runtime?.hostId ? `runtime:${this.state.runtime.hostId}` : null;
    if (!authority || authority !== here) return this.reconcileForeignOperation(record);
    let receipt: import("../../src-tauri/resources/agent/src/protocol").CommandReceipt;
    try { receipt = await backend.client.receipt(record.id); }
    catch (error) {
      if (error instanceof ApiError && error.status === 404) {
        // Same ledger that received the POST: it durably records before acting.
        await operationJournal.settle(record, "refused");
        return "Эта среда выполнения не получала этот запрос. Повторной отправки не было; верните его в черновик, если он нужен.";
      }
      throw error;
    }
    if (workspace !== (this.state.prefs.workspaceKey ?? this.state.prefs.endpoint)) throw Error("Подключение изменилось.");
    if (["accepted", "dispatching", "running", "completed", "failed"].includes(receipt.state)) {
      await operationJournal.confirm(record, true);
      return receipt.state === "failed"
        ? `Запрос был принят, но завершился ошибкой: ${receipt.error ?? "без описания"}. Повторной отправки не было.`
        : "Доставка подтверждена средой выполнения. Повторной отправки не было.";
    }
    if (receipt.state === "rejected" || receipt.state === "cancelled") {
      // The receiving ledger's definite answer settles the record (no endless "uncertain").
      await operationJournal.settle(record, receipt.state === "rejected" ? "refused" : "cancelled");
      return "Среда выполнения не выполняла этот запрос. Повторной отправки не было.";
    }
    return "Исход неизвестен: среда выполнения остановилась во время выполнения. Проверьте историю чата; повторной отправки не было.";
  }

  /**
   * Lost-ACK send recorded by an older engine or another ledger: ask the
   * runtime for origin-bound POSITIVE evidence in the imported archive. Absence
   * proves nothing; the record stays uncertain and nothing is resent.
   */
  private async reconcileForeignOperation(record: Operation): Promise<string> {
    const engine = record.engine === "opencode" ? "opencode" : record.engine === "pi" && !record.authority ? "pi-cli" : null;
    if (!engine) return "Запрос был отправлен другой средой выполнения Enki. Эта среда не может подтвердить или опровергнуть доставку. Проверьте историю чата; повторной отправки не было.";
    const evidence = await this.backend.client.migrationEvidence({ engine, sessionID: record.sessionId, messageID: record.id, directory: record.directory, text: record.text });
    if (evidence.evidence === "delivered") { await operationJournal.confirm(record, true); return evidence.detail; }
    return `${evidence.detail} Исход остаётся неизвестным; повторной отправки не было.`;
  }

  // ---------- interaction ----------

  private readonly permissionReplies = new Map<string, Promise<boolean>>();
  private interactionSnapshotVersion = 0;
  /** Reconcile policy-settled/answered cards without replaying a reply. Events
   * arriving during the read win over its snapshot; old host/folder reads lose. */
  private async refreshPermissionSnapshot(backend: AgentBackend, generation: number, directory: string, settled?: string): Promise<PermissionRequest[] | null> {
    if (backend !== this.runtime || generation !== this.connectionGeneration || directory !== this.state.directory) return null;
    const dirGeneration = this.directoryGeneration, version = ++this.interactionSnapshotVersion;
    const current = () => generation === this.connectionGeneration && backend === this.runtime
      && dirGeneration === this.directoryGeneration && directory === this.state.directory && version === this.interactionSnapshotVersion;
    const journal = new HistoryJournal();
    this.historyJournals.add(journal);
    try {
      const pending = await backend.pendingPermissions(directory);
      if (!current() || journal.overflowed) return null;
      const chat = { ...this.state.chat, permissions: Object.fromEntries(pending.filter(req => req.id !== settled).map(req => [req.id, req])) };
      for (const event of journal.events) if (event.type.startsWith("permission.")) reduceEvent(chat, { ...event, id: undefined });
      if (settled) delete chat.permissions[settled];
      this.mutate({ chat });
      return Object.values(chat.permissions);
    } catch { return null; }
    finally { this.historyJournals.delete(journal); }
  }

  async replyPermission(req: PermissionRequest, reply: "once" | "always" | "reject"): Promise<boolean> {
    const directory = this.state.directory, backend = this.runtime, generation = this.connectionGeneration;
    if (!directory || !backend) return false;
    const key = `${generation}:${req.id}`, existing = this.permissionReplies.get(key);
    if (existing) return existing;
    const current = () => generation === this.connectionGeneration && backend === this.runtime;
    const run = (async () => {
      try {
        await backend.replyPermission(req.id, reply);
        if (current()) {
          this.observePendingAsk(req.sessionID, req.id, false);
          this.mutate(s => { const permissions = { ...s.chat.permissions }; delete permissions[req.id]; return { chat: { ...s.chat, permissions } }; });
          await this.refreshPermissionSnapshot(backend, generation, directory, req.id);
        }
        return true;
      } catch (e) {
        if (!current()) return false;
        // A lost ACK or a policy change can finish it before this reply arrives.
        // Read the authority; never POST a second approval automatically.
        const pending = await this.refreshPermissionSnapshot(backend, generation, directory);
        if (pending && !pending.some(item => item.id === req.id)) return false;
        if (current()) this.patchUi({ toast: `Не удалось ответить на запрос разрешения: ${errText(e)}` });
        return false;
      }
    })();
    this.permissionReplies.set(key, run);
    try { return await run; }
    finally { if (this.permissionReplies.get(key) === run) this.permissionReplies.delete(key); }
  }

  async holdQuestion(req: QuestionRequest): Promise<void> {
    const directory = this.state.directory;
    if (!directory || this.state.activeSessionId !== req.sessionID) throw Error('Чат изменился.');
    await this.backend.holdQuestion(req.id, req.sessionID, directory);
  }

  async replyQuestion(
    req: QuestionRequest,
    answers: string[][],
    files: DraftAttachment[] = [],
  ): Promise<boolean> {
    const directory = this.state.directory;
    const backend = this.backend, generation = this.connectionGeneration;
    if (!directory || req.sessionID !== this.state.activeSessionId) return false;
    try {
      let parts: PromptRequest["parts"] = [];
      if (files.length) {
        // The composer may already target the NEXT turn. A question still
        // belongs to the currently running session and its Vision capability.
        const active = this.activeSession()?.model;
        const choice = active ? {providerID: active.providerID, modelID: active.id} : this.getModelChoice();
        const info = choice ? this.modelInfo(choice.providerID, choice.modelID) : null;
        if (!info) throw new Error('Выберите доступную модель для подготовки вложений.');
        const references = isNative() && !this.currentHost();
        const original = await this.prepareRuntimeAttachments(files, info, backend, new AbortController().signal, undefined, references);
        if (generation !== this.connectionGeneration || directory !== this.state.directory || req.sessionID !== this.state.activeSessionId)
          throw new Error('Чат изменился во время подготовки. Ответ и файлы сохранены.');
        await stageImagePromptContext({engine: this.engineIdFor(), sessionId: req.sessionID, directory,
          messageId: `${req.id}-${crypto.randomUUID()}`, parts: original, supportsVision: !!info.capabilities?.input?.image, local: references});
        if (generation !== this.connectionGeneration || directory !== this.state.directory || req.sessionID !== this.state.activeSessionId)
          throw new Error('Чат изменился. Ответ и файлы сохранены.');
        parts = imagePromptParts(original, !!info.capabilities?.input?.image, references);
      }
      // Runtime `question` tool → POST /questions/:id/reply (400 for an invalid answer, 404 once closed).
      await backend.replyQuestion(req.id, answers, directory, parts);
      if (backend === this.runtime && generation === this.connectionGeneration) this.observePendingAsk(req.sessionID, req.id, false);
      if (generation !== this.connectionGeneration || directory !== this.state.directory) return true;
      ++this.interactionSnapshotVersion;
      this.mutate((s) => {
        const questions = { ...s.chat.questions };
        delete questions[req.id];
        return { chat: { ...s.chat, questions } };
      });
      return true;
    } catch (e) {
      this.patchUi({ toast: `Не удалось отправить ответ: ${errText(e)}` });
      return false;
    }
  }

  /** Cancel, close or resend a correction receipt of the open chat. */
  async correctionAction(command: string, action: "cancel" | "close" | "retry"): Promise<void> {
    const id = this.state.activeSessionId, directory = this.state.directory, backend = this.runtime;
    if (!id || !directory || !backend) return;
    const generation = this.connectionGeneration;
    try {
      await backend.correctionAction(id, directory, command, action);
      if (backend !== this.runtime || generation !== this.connectionGeneration || directory !== this.state.directory) return;
      ++this.interactionSnapshotVersion;
      if (action === 'cancel' && this.state.activeSessionId === id)
        this.patchUi({toast:'Уточнение отменено. Основная задача не остановлена.'});
      if (action === "retry") this.patchUi({ toast: "Уточнение отправлено заново." });
      await this.refreshPermissionSnapshot?.(backend, generation, directory).catch(() => {});
      this.mutate(() => ({}));
    } catch (error) {
      this.patchUi({ toast: `Не удалось ${action === "cancel" ? "отменить" : action === "close" ? "закрыть" : "переотправить"} уточнение: ${(error as Error).message}` });
    }
  }

  async rejectQuestion(req: QuestionRequest): Promise<void> {
    const directory = this.state.directory, backend = this.runtime, generation = this.connectionGeneration;
    if (!directory || !backend) return;
    try {
      await backend.rejectQuestion(req.id, directory);
      if (backend === this.runtime && generation === this.connectionGeneration) this.observePendingAsk(req.sessionID, req.id, false);
      if (backend !== this.runtime || generation !== this.connectionGeneration || directory !== this.state.directory) return;
      ++this.interactionSnapshotVersion;
      this.mutate((s) => {
        const questions = { ...s.chat.questions };
        delete questions[req.id];
        return { chat: { ...s.chat, questions } };
      });
    } catch (e) {
      if (backend === this.runtime && generation === this.connectionGeneration) this.patchUi({ toast: `Не удалось отклонить вопрос: ${errText(e)}` });
    }
  }

  // ---------- event stream ----------

  /** One durable runtime stream per open folder (seq cursor, replay on reconnect). */
  private startEventStream(directory: string, gen: number): void {
    const ctrl = new AbortController();
    this.streamAbort = ctrl;
    const backend = this.backend, connection = this.connectionGeneration;
    backend.subscribeDirectory(directory, {
      signal: ctrl.signal,
      onEvent: (event: ServerEvent) => {
        if (gen !== this.directoryGeneration) return; // stale project events must not leak
        if (event.type === "session.model_migrated") {
          if (!ctrl.signal.aborted && backend === this.runtime && connection === this.connectionGeneration && directory === this.state.directory)
            this.projectMigratedModel(event.properties, directory);
          return;
        }
        this.handleEvent(event);
      },
      // The journal could not replay the gap (new instance / expired cursor): reconcile.
      onReset: () => {
        if (gen !== this.directoryGeneration) return;
        void this.resyncAfterReconnect(directory, gen);
        void this.restorePiRuntime(directory).catch(() => {});
      },
      onState: (state, detail) => {
        if (gen !== this.directoryGeneration) return;
        this.mutate((s) => ({
          connection: {
            ...s.connection,
            streamState: state === "closed" ? "closed" : state,
            // Time the reconnect so the UI can stay calm through short gaps.
            streamDownSince: state === "open" ? null
              : state === "reconnecting" || state === "error" || state === "closed"
                ? (s.connection.streamDownSince ?? Date.now())
                : s.connection.streamDownSince ?? null,
          },
        }));
        if (state === "open") void this.resyncAfterReconnect(directory, gen);
        if ((state === "error" || state === "reconnecting" && detail === "stream ended") && detail) {
          // Keep chat; report transport trouble without claiming the model is dead.
          const session = this.state.activeSessionId;
          reportTransportFailure(session, detail, "event-stream");
        }
      },
    });
  }

  private async resyncAfterReconnect(
    directory: string,
    gen: number,
    refreshQueues = true,
  ): Promise<void> {
    const journal = new HistoryJournal();
    this.historyJournals.add(journal);
    try {
      // Permission/question polling is optional: a backend that does not ask is
      // not probed for endpoints it never implements.
      const capabilities = this.backend.capabilities;
      const [sessions, statuses, permissions, questions] = await Promise.all([
        this.backend.listSessions(directory),
        this.backend.sessionStatuses(directory),
        capabilities.permissions
          ? this.backend.pendingPermissions(directory)
          : Promise.resolve([]),
        capabilities.questions
          ? this.backend.pendingQuestions(directory)
          : Promise.resolve([]),
      ]);
      if (gen !== this.directoryGeneration) return;
      // An incomplete journal cannot be replayed over this snapshot: retry once
      // the burst is over instead of applying a status picture with holes.
      if (journal.overflowed) { setTimeout(() => { if (gen === this.directoryGeneration) void this.resyncAfterReconnect(directory, gen, refreshQueues); }, 1_000); return; }
      for (const session of sessions) this.rememberActivitySession(session);
      const visible = sessions.filter((s) => !s.parentID);
      for (const [id, status] of Object.entries(statuses))
        this.observeSessionStatus(id, status, directory);
      this.rememberChatListing(directory, visible);
      this.mutate((s) => {
        // Authoritative reconciliation (R4): the server's status list replaces any
        // locally accumulated busy state; sessions absent from it are idle again.
        const chatSessions: ChatRootState["sessions"] = { ...s.chat.sessions };
        for (const id of Object.keys(chatSessions)) {
          // This response covers one directory; other projects' chats keep their status.
          if (this.activityDirectories.get(id) && this.activityDirectories.get(id) !== directory) continue;
          chatSessions[id] = {
            ...chatSessions[id],
            status: statuses[id] ?? { type: "idle" },
          };
        }
        for (const [id, status] of Object.entries(statuses)) {
          if (!chatSessions[id])
            chatSessions[id] = { ...emptySessionChat(), status };
        }
        const chat: ChatRootState = {
          ...s.chat,
          sessions: chatSessions,
          permissions: Object.fromEntries(permissions.map((p) => [p.id, p])),
          questions: Object.fromEntries(questions.map((q) => [q.id, q])),
        };
        for (const event of journal.events) {
          if (
            event.type === "session.status" ||
            event.type.startsWith("permission.") ||
            event.type.startsWith("question.")
          )
            reduceEvent(chat, { ...event, id: undefined });
        }
        return {
          sessions: visible.filter((x) => !x.time.archived),
          archivedSessions: visible.filter((x) => x.time.archived),
          ui: { ...s.ui, sessionListError: null },
          statuses: { ...Object.fromEntries(Object.entries(s.statuses).filter(([id]) => this.activityDirectories.get(id) && this.activityDirectories.get(id) !== directory)), ...statuses },
          connection: { ...s.connection, statusError: null },
          chat,
        };
      });
      const active = this.state.activeSessionId;
      if (active) await this.loadHistory(active, directory);
      // Queues are dispatched by the runtime; refresh only the mirror of this folder.
      if (refreshQueues) void this.restorePiRuntime(directory).catch(() => {});
    } catch (error) {
      if (gen === this.directoryGeneration) this.noteProjectFailure(error);
    } finally {
      this.historyJournals.delete(journal);
    }
  }

  private generationStats=new Map<string, {at:number; sample:GenerationSample}>();
  generationSample(session:string,provider:string,id:string){
    const entry=this.generationStats.get(JSON.stringify([this.state.prefs.endpoint,this.state.directory,session,provider,id]));
    return entry && Date.now()-entry.at<600000 ? entry.sample : undefined;
  }
  private inferenceStats=new Map<string,{requestID:string;at:number;data:PerformanceStats}>();
  modelPerformance(session:string,provider:string,id:string){
    const entry=this.inferenceStats.get(JSON.stringify([this.state.prefs.endpoint,this.state.directory,session,provider,id]));
    return entry&&Date.now()-entry.at<600000?entry.data:undefined;
  }
  private rates = new Map<string,{tps:number;estimated:boolean;at:number;expires:number}>();
  private lastRates = new Map<string,{tps:number;estimated:false;at:number;expires:number}>();
  private rememberDecode(key:string,tps:number){
    const at=Date.now();
    this.lastRates.delete(key);
    this.lastRates.set(key,{tps,estimated:false,at,expires:at+600000});
    if(this.lastRates.size>128)this.lastRates.delete(this.lastRates.keys().next().value!);
  }
  private stopLiveRate(event:ServerEvent){
    const p=event.properties;
    const part=p?.part as {type?:string;sessionID?:string;state?:{status?:string}}|undefined;
    const info=p?.info as {role?:string;sessionID?:string;time?:{completed?:number}}|undefined;
    let session:unknown;
    if(event.type==='message.updated'&&info?.role==='assistant'&&info.time?.completed)session=info.sessionID;
    else if(event.type==='message.part.updated'&&part?.type==='tool'&&part.state?.status==='running')session=part.sessionID;
    else if(event.type==='session.idle'||event.type==='session.error'||(event.type==='session.status'&&(p?.status as SessionStatus)?.type==='idle'))session=p?.sessionID;
    if(typeof session!=='string')return;
    const prefix=JSON.stringify([this.state.prefs.endpoint,this.state.directory,session]).slice(0,-1)+',';
    let changed=false;
    for(const [key,rate] of this.rates)if(rate.estimated&&key.startsWith(prefix)){this.rates.delete(key);changed=true;}
    if(changed&&session===this.state.activeSessionId)this.mutate({ui:{...this.state.ui}});
  }
  decodeRate(session:string,provider:string,id:string){
    const key=JSON.stringify([this.state.prefs.endpoint,this.state.directory,session,provider,id]);
    const rate=this.rates.get(key),last=this.lastRates.get(key),now=Date.now();
    if(rate&&now<rate.expires)return rate;
    return last&&now<last.expires?last:undefined;
  }
  private handleEvent(event: ServerEvent): void {
    this.stopLiveRate(event);
    if(event.type==='session.generation'){
      const p=event.properties;
      if(typeof p?.sessionID!=='string'||!((p.providerID==='local-glimmer'&&p.modelID==='muse-glimmer-1.5-30b-nvfp4')||(p.providerID==='local-qwen'&&p.modelID==='qwen38-flash-next')))return;
      const s=p.sample as Record<string,unknown>;
      const fields=['calls','limits','retries','repeats','cap','output','reasoning','elapsed'];
      if(!s||typeof s.stopped!=='boolean'||Object.keys(s).length!==fields.length+1||fields.some(k=>!Number.isSafeInteger(s[k])||Number(s[k])<0))return;
      const key=JSON.stringify([this.state.prefs.endpoint,this.state.directory,p.sessionID,p.providerID,p.modelID]);
      this.generationStats.delete(key);
      this.generationStats.set(key,{at:Date.now(),sample:s as GenerationSample});
      if(this.generationStats.size>128)this.generationStats.delete(this.generationStats.keys().next().value!);
      if(p.sessionID===this.state.activeSessionId)this.mutate({ui:{...this.state.ui}});
      return;
    }
    if(event.type==='session.performance'){
      const p=event.properties;
      if(typeof p?.sessionID!=='string'||p.providerID!=='local-glimmer'||p.modelID!=='muse-glimmer-1.5-30b-nvfp4'||typeof p.requestID!=='string'||!p.requestID||p.requestID.length>128)return;
      const sample=parseStats(p.sample);if(!sample)return;
      const key=JSON.stringify([this.state.prefs.endpoint,this.state.directory,p.sessionID,p.providerID,p.modelID]);
      const old=this.inferenceStats.get(key);
      if(!Object.keys(sample).length)this.rates.delete(key);
      else if(old&&old.requestID!==p.requestID)return;
      if(sample.decode && sample.decode>0)this.rememberDecode(key,sample.decode);
      this.inferenceStats.delete(key);
      this.inferenceStats.set(key,{at:Date.now(),requestID:p.requestID,data:sample});
      if(this.inferenceStats.size>128)this.inferenceStats.delete(this.inferenceStats.keys().next().value!);
      if(p.sessionID===this.state.activeSessionId)this.mutate({ui:{...this.state.ui}});
      return;
    }
    if(event.type==='session.decode'){
      const p=event.properties;
      if(typeof p?.sessionID!=='string'||typeof p.providerID!=='string'||typeof p.modelID!=='string'||typeof p.tps!=='number'||!Number.isFinite(p.tps)||p.tps<=0||typeof p.estimated!=='boolean')return;
      const key=JSON.stringify([this.state.prefs.endpoint,this.state.directory,p.sessionID,p.providerID,p.modelID]);
      const at=Date.now();
      this.rates.delete(key);
      if(p.estimated){
        this.rates.set(key,{tps:p.tps,estimated:true,at,expires:at+2000});
        if(this.rates.size>128)this.rates.delete(this.rates.keys().next().value!);
      }else this.rememberDecode(key,this.inferenceStats.get(key)?.data.decode||p.tps);
      if(p.sessionID===this.state.activeSessionId)this.mutate({ui:{...this.state.ui}});
      return;
    }
    if (event.type === "provider.catalog.updated") return; // Global stream owns the catalogue snapshot.
    // An event too large for the wire (e.g. a big attachment in a part) was
    // replaced by a stub: that chat's history is authoritative and re-read.
    if (event.type === "event.oversized") {
      const sessionID = event.properties?.sessionID;
      if (typeof sessionID === "string") {
        this.historyLoaded.delete(sessionID);
        const directory = this.state.directory;
        if (sessionID === this.state.activeSessionId && directory) void this.loadHistory(sessionID, directory);
      }
      return;
    }
    // Compaction is a runtime mutation with a measured result. Do not leave a
    // "sent" toast or an old token count behind: surface the actual outcome and
    // re-read the compacted branch before the next status is drawn.
    if (event.type === 'command.updated') {
      const r = event.properties?.receipt as { kind?: string; sessionID?: string; state?: string; error?: string } | undefined;
      if (r?.sessionID && r.sessionID === this.state.activeSessionId && (r.kind === 'compact' || r.kind === 'context.reset') &&
        ['cancelled', 'failed', 'rejected', 'uncertain'].includes(r.state ?? ''))
        this.patchUi({ toast: `${r.kind === 'compact' ? 'Сжатие' : 'Сброс контекста'}: ${r.error || 'Результат не подтверждён.'}` });
    }
    if (event.type === "session.compaction" || event.type === "session.compacted") {
      const sid = event.properties?.sessionID;
      if (typeof sid === "string" && sid === this.state.activeSessionId) {
        const failed = event.properties?.ok === false;
        const after = event.properties?.tokensAfter;
        this.patchUi({ toast: event.properties?.reset === true ? 'Контекст сброшен. Переписка сохранена.' : failed
          ? `Сжатие контекста не удалось: ${typeof event.properties?.error === "string" ? event.properties.error : "причина не сообщена"}`
          : typeof after === "number" && Number.isFinite(after)
            ? `Контекст сжат: ${after.toLocaleString("ru-RU")} токенов в рабочем контексте.`
            : "Сжатие контекста завершено; точный размер пока не измерен." });
        const directory = this.state.directory;
        if (!failed && directory) void this.loadHistory(sid, directory).catch(() => {});
      }
    }
    if (event.type === "session.history" && event.properties?.reason === "compaction") {
      const sid = event.properties?.sessionID, directory = this.state.directory;
      if (typeof sid === "string" && sid === this.state.activeSessionId && directory)
        void this.loadHistory(sid, directory).catch(() => {});
    }
    // Queue, dialog, schedule, notice and broker events never reach the chat reducer.
    if (routeRuntimeEvent(event, this.runtimeSync, this.agentDialogs)) return;
    this.indexSidebarEvent(event);
    if (typeof event.properties?.sessionID === "string")
      this.observeActivityFailure(event, event.properties.sessionID, this.state.directory ?? undefined);
    if ((event.type === "session.status" || event.type === "session.idle") &&
        typeof event.properties?.sessionID === "string") {
      this.observeSessionStatus(
        event.properties.sessionID,
        event.type === "session.status"
          ? ((event.properties.status as SessionStatus) ?? { type: "idle" })
          : { type: "idle" },
        this.state.directory ?? undefined,
        event.type === "session.idle",
      );
    }
    if (
      (event.type === "session.status" || event.type === "session.error" || event.type === "session.idle") &&
      typeof event.properties?.sessionID === "string"
    )
      this.statusVersions.set(
        event.properties.sessionID,
        ++this.statusSequence,
      );
    for (const journal of this.historyJournals) journal.push(event);
    if (event.type === "session.updated" && event.properties?.info) {
      const info = event.properties.info as Session;
      this.mutate((s) => {
        const merged = s.sessions.some((x) => x.id === info.id)
          ? s.sessions.map((x) => (x.id === info.id ? { ...x, ...info,
              ...((x.model?.selectionRevision ?? 0) > (info.model?.selectionRevision ?? 0) ? {model:x.model} : {}) } : x))
          : s.sessions;
        // keep the archived/live split consistent when the flag arrives via event
        return info.time?.archived
          ? { sessions: merged.filter((x) => x.id !== info.id) }
          : { sessions: merged };
      });
    }
    if (event.type === "session.created" || event.type === "session.deleted") {
      // List refresh only — must never touch the project/stream generation (R1).
      void this.refreshSessions();
      return;
    }
    // Pausing errors are classified by the runtime, which disarms its own queue
    // and announces it through `queue.updated`.
    const changed = reduceEvent(this.state.chat, event);
    if (changed) {
      this.state = { ...this.state, rev: this.state.rev + 1 };
      const part = event.properties?.part as MessagePart | undefined;
      this.notifications.notify(event.type === 'message.part.delta' ||
        (event.type === 'message.part.updated' && (part?.type === 'text' || part?.type === 'reasoning')));
    }
    // A settled background chat may push stream-only slots over their bound.
    const sessionID = event.properties?.sessionID;
    if (typeof sessionID === "string" && sessionID !== this.state.activeSessionId && (event.type === "session.idle"
        || (event.type === "session.status" && (event.properties?.status as SessionStatus | undefined)?.type === "idle")))
      this.evictInactiveTranscripts();
  }

  activityStatus(id: string): SessionStatus | undefined {
    return this.state.activityStatuses[id] ??
      this.state.chat.sessions[id]?.status ?? this.state.statuses[id];
  }

  /** The error remains in history; the sidebar only marks an unread result. */
  sessionHasAttention(id: string): boolean {
    const slot = this.state.chat.sessions[id];
    return this.isUnread(id) && !!slot?.lastError && slot.lastOutcome?.state !== "completed";
  }

  isUnread(id: string): boolean {
    return Boolean(this.state.prefs.unreadSessions?.[id]);
  }

  hasUnreadInDirectory(directory: string): boolean {
    return Object.entries(this.state.prefs.unreadSessions ?? {})
      .some(([id, item]) => item.directory === directory && this.visibleActivity(id));
  }

  hasRunningInDirectory(directory: string): boolean {
    return Object.entries(this.state.activityStatuses).some(([id, status]) =>
      this.activityDirectories.get(id) === directory && this.visibleActivity(id) &&
      (status.type === "busy" || status.type === "retry"));
  }

  private isViewing(id: string): boolean {
    return this.state.activeSessionId === id &&
      this.conversationAtBottom && !this.state.ui.settingsOpen && !this.state.ui.historyLoading &&
      typeof document !== "undefined" && !document.hidden && document.hasFocus();
  }

  setConversationAtBottom(atBottom: boolean): void {
    if (this.conversationAtBottom === atBottom) return;
    this.conversationAtBottom = atBottom;
    if (atBottom) this.markReadIfViewing();
  }

  markReadIfViewing(): void {
    const id = this.state.activeSessionId;
    if (!id || !this.isViewing(id) || !this.isUnread(id)) return;
    this.clearUnread(id);
  }

  private clearUnread(id: string): void {
    if (!this.isUnread(id)) return;
    const unread = { ...this.state.prefs.unreadSessions };
    delete unread[id];
    this.mutate((s) => ({ prefs: { ...s.prefs, unreadSessions: unread } }));
    this.persistPrefs();
  }

  private visibleActivity(id: string): boolean {
    const session = this.activitySessions.get(id);
    // An unresolved old mark is not evidence that its project is hidden.
    return !session || (!session.parentID && !session.time?.archived && !this.isProjectHidden(session.directory));
  }

  private rememberActivitySession(session: Session): void {
    this.activityRevisions.set(session.id, (this.activityRevisions.get(session.id) ?? 0) + 1);
    this.activitySessions.set(session.id, session);
    this.activityDirectories.set(session.id, session.directory);
    if (session.parentID || session.time?.archived) this.clearUnread(session.id);
  }

  private resolveActivitySession(id: string, directory?: string): Promise<Session | undefined> {
    const known = this.activitySessions.get(id);
    if (known) { this.rememberActivitySession(known); return Promise.resolve(known); }
    const existing = this.activityLookups.get(id);
    if (existing) return existing;
    const backend = this.backend, generation = this.connectionGeneration;
    const current = () => backend === this.backend && generation === this.connectionGeneration;
    const revision = this.activityRevisions.get(id);
    const promise = backend.getSession(id, directory ?? null).then(session => {
      if (!current()) return;
      if (revision !== this.activityRevisions.get(id)) return this.activitySessions.get(id);
      this.rememberActivitySession(session);
      if (!session.parentID && !session.time.archived) this.updateSidebarSession(session);
      return session;
    }).catch(error => {
      // A failed connection is not evidence that a result has been read or deleted.
      if (current() && revision === this.activityRevisions.get(id) && error instanceof ApiError && error.status === 404) this.forgetActivity(id);
      return undefined;
    }).finally(() => { if (this.activityLookups.get(id) === promise) this.activityLookups.delete(id); });
    this.activityLookups.set(id, promise);
    return promise;
  }

  private async reconcileUnreadSessions(directory?: string): Promise<void> {
    const entries = Object.entries(this.state.prefs.unreadSessions ?? {})
      .filter(([, item]) => !directory || item.directory === directory);
    // Bound startup load; an old unread root outside the list's first page is resolved individually.
    for (let i = 0; i < entries.length; i += 8) {
      const backend = this.backend, generation = this.connectionGeneration;
      await Promise.all(entries.slice(i, i + 8).map(([id, item]) => this.resolveActivitySession(id, item.directory)));
      if (backend !== this.backend || generation !== this.connectionGeneration) return;
    }
  }

  /** Sessions blocked on the person: a question, permission or dialog is open.
   * The spinner would claim "working" while nothing can progress without him. */
  private pendingAsks = new Map<string, Set<string>>();
  private closedAsks = new Set<string>();

  /** Announced completion per session, tied to that turn's `session.updated`.
   * A redelivered idle carries the same stamp, so it never announces twice —
   * even minutes later, after the person already read the result. */
  private announcedCompletion = new Map<string, { at: number; updated: number }>();
  private errorSoundAt = new Map<string, number>();

  /** True while an interaction waits for this session's answer. */
  sessionNeedsAnswer(id: string): boolean {
    return this.pendingAsks.has(id) || this.agentDialogs.all().some(dialog => dialog.sessionID === id);
  }

  private observePendingAsk(id: string, requestID: string, open: boolean, directory?: string): void {
    if (directory && !this.activityDirectories.has(id)) this.activityDirectories.set(id, directory);
    // Local ACK can precede (or replace) the global reply event. A delayed
    // duplicate ask must not put the sidebar back into the waiting state.
    const key = JSON.stringify([id, requestID]);
    if (open && this.closedAsks.has(key)) return;
    if (!open) {
      this.closedAsks.add(key);
      if (this.closedAsks.size > 512) this.closedAsks.delete(this.closedAsks.values().next().value!);
    }
    const open_asks = this.pendingAsks.get(id) ?? new Set<string>();
    const wasBlocked = open_asks.size > 0;
    if (open) open_asks.add(requestID); else open_asks.delete(requestID);
    if (open_asks.size) this.pendingAsks.set(id, open_asks); else this.pendingAsks.delete(id);
    // The dot and the sound exist so a blocked chat is noticed from elsewhere; a
    // replayed event for an already open request must not announce it again.
    if (open && !wasBlocked && !this.isViewing(id) && this.visibleActivity(id)) this.announceAttention(id, directory);
    this.mutate(() => ({}));
  }

  /** Запуск уже озвучен?Stamp берётся из `time.updated` сессии: это то, что
   * действительно различает два завершения. Отметка лежит в prefs, потому что после
   * перезапуска приложения память пуста, а прошлый запуск никуда не делся. */
  private notifiedTurn(id: string, kind: "completed" | "failed"): number {
    return this.state.prefs.notifiedTurns?.[id]?.[kind] ?? -1;
  }

  private rememberNotifiedTurn(id: string, kind: "completed" | "failed", stamp: number): void {
    if (this.notifiedTurn(id, kind) >= stamp) return;
    const current = this.state.prefs.notifiedTurns ?? {};
    const merged = { ...current, [id]: { ...current[id], [kind]: stamp } };
    const keys = Object.keys(merged);
    const turns = keys.length > 500
      ? Object.fromEntries(keys.slice(-500).map((key) => [key, merged[key]]))
      : merged;
    this.mutate((s) => ({ prefs: { ...s.prefs, notifiedTurns: turns } }));
    this.persistPrefs();
  }

  /** Новый запуск обязан звенеть заново, даже если прошлый был озвучен до перезапуска. */
  private clearNotifiedTurn(id: string): void {
    const entry = this.state.prefs.notifiedTurns?.[id];
    if (!entry || (entry.completed === undefined && entry.failed === undefined)) return;
    const turns = { ...this.state.prefs.notifiedTurns, [id]: {} };
    this.mutate((s) => ({ prefs: { ...s.prefs, notifiedTurns: turns } }));
    this.persistPrefs();
  }

  private markActivityUnread(id: string, directory?: string): void {
    let unread = { ...this.state.prefs.unreadSessions, [id]: {
      time: Date.now(), directory: this.activityDirectories.get(id) ?? directory,
    } };
    if (Object.keys(unread).length > 500) unread = Object.fromEntries(Object.entries(unread)
      .sort((a, b) => a[1].time - b[1].time).slice(-500));
    this.mutate(s => ({ prefs: { ...s.prefs, unreadSessions: unread } }));
    this.persistPrefs();
  }

  /** Mark a chat that needs the person: unread dot plus one chime per event. */
  private announceAttention(id: string, directory?: string): void {
    if (!this.visibleActivity(id) || this.isViewing(id)) return;
    this.markActivityUnread(id, directory);
    this.playEventSound("attention");
  }

  private finishActivity(id: string, directory?: string): void {
    if (!this.visibleActivity(id) || this.isViewing(id)) return;
    // Identity comparison of freshly built status objects never matched, so every
    // redelivered idle re-announced the same completion. The marker is keyed to
    // the turn, which is what actually distinguishes two completions.
    const now = Date.now();
    const stamped = this.activitySessions.get(id)?.time?.updated ?? 0;
    const previous = this.announcedCompletion.get(id);
    if (previous && now - previous.at < 2_000) return;
    // Ten minutes later the runtime may deliver the very same idle again (reconnect,
    // restart, replay). Without a turn stamp that looked like a fresh completion:
    // a chime and a dot in a chat where nothing new had happened.
    if (stamped > 0 && this.notifiedTurn(id, "completed") >= stamped) return;
    this.announcedCompletion.set(id, { at: now, updated: Math.max(stamped, previous?.updated ?? 0) });
    if (stamped > 0) this.rememberNotifiedTurn(id, "completed", stamped);
    this.markActivityUnread(id, directory);
    if (!this.errorSoundAt.has(id)) this.playEventSound("complete");
  }

  private observeActivityFailure(event: ServerEvent, id: string, directory?: string): boolean {
    if (event.type === 'session.outcome' && event.properties?.reason === 'correction-cancelled') return true;
    if (event.type !== "session.error" && (event.type !== "session.outcome"
        || (event.properties?.state !== "failed" && event.properties?.state !== "cancelled"))) return false;
    if(event.properties?.state!=='cancelled') taskFailure(id,event.properties?.commandID,event.properties?.reason==='verification');
    const now = Date.now(), previous = this.errorSoundAt.get(id);
    if (previous === undefined || now - previous >= 5_000) {
      const stamped = this.activitySessions.get(id)?.time?.updated ?? 0;
      if (stamped > 0 && this.notifiedTurn(id, "failed") >= stamped) return true;
      this.errorSoundAt.set(id, now);
      if (stamped > 0) this.rememberNotifiedTurn(id, "failed", stamped);
      this.observeSessionStatus(id, { type: "idle" }, directory, true);
      this.playEventSound("error");
    }
    return true;
  }

  private observeSessionStatus(id: string, status: SessionStatus, directory?: string, completed = false): void {
    // A listing/stream directory is only a hint. Once the session itself has been
    // seen (`rememberActivitySession`), its own directory stays authoritative.
    if (directory && !this.activityDirectories.has(id))
      this.activityDirectories.set(id, directory);
    const previous = this.activityStatus(id);
    const wasRunning = previous?.type === "busy" || previous?.type === "retry";
    const wasActive = wasRunning || previous?.type === "waiting";
    const running = status.type === "busy" || status.type === "retry";
    const active = running || status.type === "waiting";
    // `session.idle` is emitted by the runtime on settlement. It is completion
    // evidence even if a busy status was missed during reconnect or MCP recovery.
    // `session.idle` is completion evidence even if a busy status was missed
    // (reconnect, MCP recovery). The same event can also be delivered again and
    // again, so a completion counts only when that turn was not announced yet.
    const knownSession = this.activitySessions.get(id) ?? this.state.sessions.find(x => x.id === id)
      ?? this.state.prefs.projectlessSessions?.find(x => x.id === id);
    const stamp = knownSession?.time?.updated ?? 0;
    const announced = this.announcedCompletion.get(id);
    const redelivered = status.type === "idle" && completed && !!announced
      && (stamp === 0 || stamp <= announced.updated) && Date.now() - announced.at < 60_000;
    // A terminal event outlives a lost question/permission reply on the global stream.
    // This is only the notification cache; actual prompts and dialogs remain authoritative.
    if (completed && status.type === 'idle') this.pendingAsks.delete(id);
    const finished = status.type === "idle" && (wasRunning || (completed && !redelivered));
    const changed = !previous || previous.type !== status.type;
    // Only entering/leaving active work changes sidebar order. Model-transition
    // waiting/busy flapping inside one turn must not move a row.
    if (changed && ((active && !wasActive) || (finished && wasActive))) this.statusObservedAt.set(id, Date.now());
    if (previous?.type === status.type && !running && !(completed && status.type === "idle")) return;
    if (running) {
      // A new turn resets the marker: its completion must notify again.
      this.announcedCompletion.delete(id);
      this.clearNotifiedTurn(id);
      if (!wasRunning) this.errorSoundAt.delete(id);
      this.clearUnread(id);
    }
    if (running || status.type === "waiting") this.ensureActivitySweep();
    this.mutate(s => ({ activityStatuses: { ...s.activityStatuses, [id]: status } }));
    const known = this.activitySessions.get(id) ?? this.state.sessions.find(x => x.id === id)
      ?? this.state.prefs.projectlessSessions?.find(x => x.id === id);
    if (known) {
      this.rememberActivitySession(known);
      if (finished) this.finishActivity(id, directory);
    } else {
      const backend = this.backend, generation = this.connectionGeneration;
      void this.resolveActivitySession(id, directory).then(session => {
        if (session && finished && backend === this.backend && generation === this.connectionGeneration)
          this.finishActivity(id, directory);
      });
    }
    if (finished && this.hubCatalogPending) queueMicrotask(() => void this.ensureHubModels().catch(() => {}));
  }

  private startGlobalStream(backend: AgentBackend, generation: number): void {
    const ctrl = new AbortController();
    this.globalAbort = ctrl;
    let opened = false;
    let reconnect = 0;
    backend.subscribeAll({
      signal: ctrl.signal,
      onEvent: ({ directory, payload }) => {
        if (generation !== this.connectionGeneration || backend !== this.runtime ||
            !payload || typeof payload.type !== "string") return;
        if (payload.type === "provider.catalog.updated") {
          void backend.providers(ctrl.signal, null).then(providers => {
            if (generation !== this.connectionGeneration || backend !== this.runtime || ctrl.signal.aborted) return;
            this.mutate({ providers: providers.all ?? [], connectedProviderIds: providers.connected ?? [], providerDefaults: providers.default ?? null, modelCatalogChecking: providers.checking === true });
          }).catch(() => undefined);
          return;
        }
        if (payload.type === "session.model_migrated") {
          if (!ctrl.signal.aborted) this.projectMigratedModel(payload.properties, directory);
          return;
        }
        // Runtime-only events of other folders (and runtime-wide broker relays);
        // the open folder's stream already routes its own, and routing is idempotent.
        if ((directory ?? null) !== this.state.directory && routeRuntimeEvent(payload, this.runtimeSync, this.agentDialogs)) return;
        this.indexSidebarEvent(payload);
        if (payload.type === "session.updated" && payload.properties?.info) {
          const info = payload.properties.info as Session;
          if (info.id && info.directory) this.activityDirectories.set(info.id, info.directory);
          if (info.id && info.time?.archived) this.clearUnread(info.id);
        }
        const id = payload.properties?.sessionID ?? (payload.properties?.info as Session | undefined)?.id;
        if (typeof id !== "string") return;
        if (payload.type === "session.deleted") {
          this.forgetActivity(id);
          return;
        }
        if (payload.type === "question.asked" || payload.type === "permission.asked") {
          const request = (payload.properties as { id?: unknown }).id;
          if (typeof request === "string" && request) this.observePendingAsk(id, request, true, directory);
          return;
        }
        if (payload.type === "question.replied" || payload.type === "question.rejected" || payload.type === "permission.replied") {
          const request = (payload.properties as { requestID?: unknown }).requestID;
          if (typeof request === "string" && request) this.observePendingAsk(id, request, false, directory);
          return;
        }
        if (this.observeActivityFailure(payload, id, directory)) return;
        if (payload.type === "session.status" || payload.type === "session.idle") {
          this.observeSessionStatus(id,
            payload.type === "session.status"
              ? ((payload.properties.status as SessionStatus) ?? { type: "idle" })
              : { type: "idle" },
            directory,
            payload.type === "session.idle");
        }
      },
      onState: (state) => {
        if (generation !== this.connectionGeneration || backend !== this.backend) return;
        this.mutate(s => ({connection: {...s.connection, globalStreamState: state === "closed" ? "closed" : state}}));
        if (state === "open") {
          if (opened) {
            // Settings and catalogue events can be missed during a stream gap.
            // Do not overwrite newer pushes while the snapshots are in flight.
            const ticket = ++reconnect, previous = this.state.compaction, catalog = this.state.providers;
            const current = () => !ctrl.signal.aborted && generation === this.connectionGeneration && backend === this.runtime && ticket === reconnect;
            if (this.runtime && backend === this.runtime) {
              void this.runtime.client.settings().then(settings => {
                if (current() && previous === this.state.compaction) this.runtimeSync.settings?.(settings);
              }).catch(() => undefined);
              void backend.providers(ctrl.signal, null).then(snapshot => {
                if (current() && catalog === this.state.providers) this.mutate({ providers: snapshot.all ?? [], connectedProviderIds: snapshot.connected ?? [], providerDefaults: snapshot.default ?? null, modelCatalogChecking: snapshot.checking === true });
              }).catch(() => undefined);
            }
            void taskScheduler().refresh();
            void this.reconcileBackgroundActivity(backend, generation);
            void this.loadRecentSessions(this.state.recentSessionList.archived);
            for (const dir of this.projectDirectories())
              if (this.isProjectExpanded(dir)) void this.loadProjectSessions(dir, { force: true });
          }
          opened = true;
        }
      },
    });
  }

  private forgetActivity(id: string): void {
    this.updateSidebarSession(null, id);
    this.activityDirectories.delete(id);
    this.pendingAsks.delete(id);
    this.activitySessions.delete(id);
    this.statusObservedAt.delete(id);
    this.errorSoundAt.delete(id);
    this.activityRevisions.set(id, (this.activityRevisions.get(id) ?? 0) + 1);
    const unreadSessions = { ...this.state.prefs.unreadSessions };
    delete unreadSessions[id];
    const activityStatuses = { ...this.state.activityStatuses };
    delete activityStatuses[id];
    this.mutate((s) => ({
      activityStatuses,
      sessions: s.sessions.filter((item) => item.id !== id),
      archivedSessions: s.archivedSessions.filter((item) => item.id !== id),
      prefs: {
        ...s.prefs,
        unreadSessions,
        projectlessSessions: s.prefs.projectlessSessions?.filter((item) => item.id !== id),
      },
    }));
    this.persistPrefs();
  }

  /** A stale busy/waiting mark must clear even without a reconnect: while any
   * session claims work, its status is re-checked against the runtime. */
  private activitySweep?: ReturnType<typeof setInterval>;
  private ensureActivitySweep(): void {
    if (this.activitySweep) return;
    this.activitySweep = setInterval(() => {
      if (this.state.connection.phase !== "connected") return;
      const claimed = Object.values(this.state.activityStatuses)
        .some(status => status.type === "busy" || status.type === "retry" || status.type === "waiting");
      if (!claimed) return;
      void this.reconcileBackgroundActivity(this.backend, this.connectionGeneration);
    }, 20_000);
  }

  private async reconcileBackgroundActivity(backend: AgentBackend, generation: number) {
    const directories = new Set<string>();
    for (const [id, status] of Object.entries(this.state.activityStatuses))
      if (status.type === "busy" || status.type === "retry" || status.type === "waiting") {
        const dir = this.activityDirectories.get(id);
        if (dir) directories.add(dir);
      }
    for (const dir of directories) {
      try {
        const statuses = await backend.sessionStatuses(dir);
        if (generation !== this.connectionGeneration || backend !== this.backend) return;
        for (const id of activeStatusIds(this.state.activityStatuses, (sessionID) => this.activityDirectories.get(sessionID), dir))
          this.observeSessionStatus(id, statuses[id] ?? { type: "idle" }, dir);
      } catch { /* Keep prior state until a confirmed server status arrives. */ }
    }
  }

  // ---------- ui helpers ----------

  setUi(patch: Partial<UiState>): void {
    this.patchUi(patch.settingsOpen === false ? {...patch, openModelContext:false} : patch);
    if (patch.settingsOpen === false) this.markReadIfViewing();
  }

  /** Shell/Git belong to the connected workspace, independently of the chat's agent. */
  workspaceToolsAvailable(): boolean {
    return this.state.connection.phase === "connected" && this.backend.capabilities.pty;
  }

  async toggleTerminal(): Promise<void> {
    const next = !this.state.prefs.layout.bottomOpen;
    if (next && !this.workspaceToolsAvailable()) {
      this.patchUi({ toast: "Этот агент не предоставляет терминал." });
      return;
    }
    if (next && !(await this.ensureChatWorkspace())) return;
    this.setLayout({ bottomOpen: next });
  }

  setLayout(patch: Partial<Prefs["layout"]>): void {
    this.mutate((s) => ({
      prefs: { ...s.prefs, layout: { ...s.prefs.layout, ...patch } },
    }));
    this.persistPrefs();
  }

  setAppearance(patch: Partial<Appearance>): void {
    const appearance = normalizeAppearance({ ...this.state.prefs.appearance, ...patch });
    this.mutate(s => ({ prefs: { ...s.prefs, appearance } }));
    this.persistPrefs();
    applyAppearance(appearance);
  }

  setTheme(theme: Prefs["theme"]): void {
    this.mutate((s) => ({ prefs: { ...s.prefs, theme } }));
    this.persistPrefs();
    applyTheme(theme);
  }

  pendingInteraction(sessionId: string | null): {
    permissions: PermissionRequest[];
    questions: QuestionRequest[];
  } {
    if (!sessionId) return { permissions: [], questions: [] };
    return pendingForSession(this.state.chat, sessionId);
  }
}

export { errText } from "./errors";

export const store = new Store();
const stopCatalogPersistence = modelServices.subscribe(() => store.syncModelServiceCatalogs());
let hubModels: HubModelServices | undefined, stopHubModels: (() => void) | undefined, disposed = false;
if (isNative()) modelServices.waitForHub(import("../models/hub").then(({HubModelServices}) => {
  if (disposed) return;
  // Display/probe only: the runtime owns Hub readiness and whole-turn leases.
  hubModels = new HubModelServices();
  stopHubModels = modelServices.attachHub(hubModels);
  hubModels.start();
}));
const refreshHubModels = () => { hubModels?.connectionChanged(); void hubModels?.refresh().catch(() => {});
  void store.ensureHubModels(true).catch(() => {}); };
if (typeof window !== "undefined") window.addEventListener("arvela-hub-config-changed", refreshHubModels);
try {
  modelServices.configure(store.state.prefs.modelServices ?? []);
} catch (error) {
  store.state = { ...store.state, ui: { ...store.state.ui, toast: `Проверьте настройки сервисов моделей: ${errText(error)}` } };
}
import.meta.hot?.dispose(() => { disposed = true; stopCatalogPersistence(); stopHubModels?.(); hubModels?.dispose(); window.removeEventListener("arvela-hub-config-changed", refreshHubModels); store.dispose(); });

export function useAppSelector<T extends object>(select: (state: AppState) => T): T {
  const snapshot=useMemo(()=>selectedSnapshot(store.getSnapshot,select,shallowEqual),[select]);
  return useSyncExternalStore(store.subscribe,snapshot);
}

export function useAppState(): AppState {
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}

export function applyTheme(theme: Prefs["theme"]): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  const mq = window.matchMedia("(prefers-color-scheme: dark)");
  const effective =
    theme === "system" ? (mq.matches ? "dark" : "light") : theme;
  root.dataset.theme = effective;
  root.style.colorScheme = effective;
  applyAppearance(store.state.prefs.appearance);
}

const stopNotSentWatch = operationJournal.subscribe(() => {
  void store.refreshNotSent(store.state.activeSessionId);
  for (const sessionId of [...store.notSent.keys()]) if (sessionId !== store.state.activeSessionId) void store.refreshNotSent(sessionId);
});
void stopNotSentWatch;

if (typeof window !== "undefined") {
  window
    .matchMedia("(prefers-color-scheme: dark)")
    .addEventListener("change", () => applyTheme(store.state.prefs.theme));
}
