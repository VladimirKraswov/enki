// The only production module that imports values from the Pi SDK packages.
//
// Every other runtime module depends on the narrow types re-exported here, so an
// SDK upgrade is reviewed in one file plus `translate.ts`/`history.ts`, which
// read SDK entry/event shapes through these aliases. Verified against the
// published declarations of @earendil-works/pi-coding-agent 1.8.0.

import { syncOwnedFile } from "../platform/owned-sync.ts";
import { DEFAULT_SHELL_TIMEOUT_SECONDS, withShellTimeout } from "./shell-timeout.ts";
import {
  createAgentSession,
  createBashToolDefinition,
  createPowerShellToolDefinition,
  estimateTokens,
  AgentSessionRuntime,
  resizeImage, formatDimensionNote,
  parseSessionEntries,
  migrateSessionEntries,
  type AgentSessionServices,
  type CreateAgentSessionRuntimeFactory,
  type FileEntry,
  type ExtensionCommandContextActions,
  ModelRuntime,
  ProjectTrustStore,
  SessionManager,
  SettingsManager,
  VERSION,
  type AgentSession,
  type AgentSessionEvent,
  type ExtensionAPI,
  type ExtensionUIContext,
  type InlineExtension,
  type SessionEntry,
  type SessionInfo,
} from "@earendil-works/pi-coding-agent";
export {resizeImage, formatDimensionNote};
import type { AgentMessage, ThinkingLevel } from "@earendil-works/pi-agent-core";
import { getSupportedThinkingLevels, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import type {
  Api, AssistantMessage, AuthOperationOptions, Credential, CredentialInfo, CredentialStore, ImageContent, Model,
  ToolResultMessage, UserMessage,
} from "@earendil-works/pi-ai";
import fs from "node:fs";
import { FULL_READ_BUDGET, ROTATE_BYTES, readHeaderLine, scanHead, scanTail, HEAD_BUDGET, TAIL_BUDGET } from "../sessions/tail-scan.ts";
import path from "node:path";
import { ScopedResources } from "../plugin-ui/scoped-resources.ts";
import { SDK_VERSION } from "../protocol.ts";
import { projectToolEnvironment } from "../platform/environment.ts";
import { applyHeaders, type ConfigProjection } from "../models/config.ts";
import { InferenceObserver, ModelSlotQueue, stableTools } from './inference-transport.ts';
import type { InferenceProgress } from '../inference-progress.ts';
import { providerFetch, loopbackEndpoint } from "./local-transport.ts";
import { astraFetch, astraTiming } from './astra-transport.ts';
import { grokFetch } from './grok-transport.ts';
import { modelBudget, isLocalProvider } from '../context-budget.ts';
import {recoverLocalSummary} from './summary-recovery.ts';
import { flashNextPayload } from './flash-next-profile.ts';
import { glimmerPayload } from './glimmer-profile.ts';

import { cadPayload, cadRoute, cadTool } from './cad-profile.ts';
const localInferencePayload = (model: Model<Api>, payload: unknown) => cadPayload(model, glimmerPayload(model, flashNextPayload(model, payload)));

export type SdkSession = AgentSession;
export type SdkSessionRuntime = AgentSessionRuntime;
export type SdkCommandActions = ExtensionCommandContextActions;
export type SdkEvent = AgentSessionEvent;
export type SdkEntry = SessionEntry;
export type SdkSessionInfo = SessionInfo;
export type SdkModel = Model<Api>;
export type SdkImage = ImageContent;
export type SdkThinkingLevel = ThinkingLevel;
export type SdkExtension = InlineExtension;
export type SdkExtensionApi = ExtensionAPI;
export type SdkUiContext = ExtensionUIContext;
export type SdkModelRuntime = ModelRuntime;
export type SdkMessage = AgentMessage;
export type SdkAssistantMessage = AssistantMessage;
export type SdkUserMessage = UserMessage;
export type SdkToolResultMessage = ToolResultMessage;
export type SdkCredentialStore = CredentialStore;
export type SdkCredential = Credential;
export type SdkCredentialInfo = CredentialInfo;
export type SdkAuthOptions = AuthOperationOptions;

export const THINKING_LEVELS: readonly SdkThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

export function isThinkingLevel(value: unknown): value is SdkThinkingLevel {
  return typeof value === "string" && (THINKING_LEVELS as readonly string[]).includes(value);
}

export function assertPinnedSdk(): void {
  if (VERSION !== SDK_VERSION)
    throw new Error(`Enki Runtime adapter is written for Pi SDK ${SDK_VERSION}; installed ${VERSION}. Rebuild the runtime artifact.`);
}

export interface ModelRuntimeOptions {
  agentDir: string;
  /**
   * "vault": credentials live in the OS vault behind the native broker.
   * "agent-dir": Pi's standard agentDir/auth.json (remote hosts, explicit choice).
   * "memory": tests.
   */
  credentials: { kind: "vault"; store: SdkCredentialStore } | { kind: "agent-dir" } | { kind: "memory" };
  allowNetwork: boolean;
  signal?: AbortSignal;
  /**
   * Verified imported configuration. Its immutable generation models.json
   * (sanitized: no apiKey/headers) replaces agentDir/models.json so the SDK
   * keeps its own merge/modelOverrides/oauth semantics; literal secrets never
   * enter SDK config interpolation.
   */
  config?: ConfigProjection;
}

/** Projection bound to a model runtime: every session opened on it gets the
 * preflight and header injector, including ephemeral model-access checks. */
const projections = new WeakMap<SdkModelRuntime, ConfigProjection>();
const modelConfigPaths = new WeakMap<SdkModelRuntime, string>();

export async function createModelRuntime(options: ModelRuntimeOptions): Promise<SdkModelRuntime> {
  const credentials = options.credentials.kind === "vault" ? options.credentials.store
    : options.credentials.kind === "memory" ? new InMemoryCredentialStore() : undefined;
  if (options.config && options.credentials.kind === "agent-dir")
    throw new Error("Импортированные настройки требуют хранилища ключей Enki, а не auth.json.");
  const runtime = await ModelRuntime.create({
    authPath: `${options.agentDir}/auth.json`,
    modelsPath: options.config?.modelsPath ?? `${options.agentDir}/models.json`,
    modelsStorePath: `${options.agentDir}/models-store.json`,
    allowModelNetwork: options.allowNetwork,
    modelRefreshTimeoutMs: 15_000,
    signal: options.signal,
    ...(credentials ? { credentials } : {}),
  });
  if (options.config) projections.set(runtime, options.config);
  modelConfigPaths.set(runtime, options.config?.modelsPath ?? `${options.agentDir}/models.json`);
  return runtime;
}

export function configProjection(runtime: SdkModelRuntime): ConfigProjection | undefined {
  return projections.get(runtime);
}

interface ProviderHeadersEvent { headers: Record<string, string | null | undefined>; model?: { provider?: string; id?: string } }

/** Host prelude: literal imported headers, mutated in place (null deletes). The
 * SDK ignores the return value and swallows exceptions, so admission relies on
 * `assertAdmissible` + the credential store, never on this hook throwing. */
function configHeaders(projection: ConfigProjection): SdkExtension {
  return { name: "<enki-host:config-headers>", factory: pi => {
    pi.on("before_provider_headers", (event, ctx) => {
      const typed = event as unknown as ProviderHeadersEvent;
      const model = typed.model ?? (ctx as { model?: { provider?: string; id?: string } }).model;
      if (!model?.provider || !typed.headers) return;
      applyHeaders(typed.headers, projection.headersFor(model.provider, model.id));
    });
  } };
}

export interface ResourceSpec {
  harnessProfiles?:()=>import('../harness-profile.ts').HarnessProfile[]|undefined;
  /** Inline Enki extensions (gate, policy, bridges) bound to this session. */
  extensions: SdkExtension[];
  /** User/plugin extension files explicitly configured in Enki settings. */
  extensionPaths: string[];
  skillPaths: string[];
  enableCatalogSkills?: boolean;
  promptPaths: string[];
  themePaths?: string[];
  /** Explicit inherited context files supplied by the project boundary. */
  contextPaths?: string[];
  /** Explicit override; normal Pi discovery stays on otherwise. */
  noDiscoveredExtensions: boolean;
  /** Decision for project-local `.pi` resources; undecided projects are not trusted. */
  projectTrusted: (cwd: string) => Promise<boolean>;
  /** Finish bounded host tool discovery BEFORE SDK snapshots its base prompt. */
  preparePrompt?(): Promise<void>;
}

/** Validate an explicit Enki resource selection without discovering the owner's
 * Pi profile. The returned lists are detached from mutable settings arrays. */
export function qualifiedResourceSpec(input: ResourceSpec): ResourceSpec {
  const paths = (values: string[], kind: string): string[] => [...new Set(values.map(file => {
    if (!path.isAbsolute(file) || file.includes("\0")) throw new Error(`Путь ${kind} должен быть абсолютным.`);
    return path.normalize(file);
  }))];
  return { ...input, extensions: [...input.extensions], extensionPaths: paths(input.extensionPaths, "расширения"),
    skillPaths: paths(input.skillPaths, "навыка"), promptPaths: paths(input.promptPaths, "шаблона"),
    ...(input.contextPaths ? { contextPaths: paths(input.contextPaths, "контекста") } : {}),
    ...(input.themePaths ? { themePaths: paths(input.themePaths, "темы") } : {}) };
}

export interface SettingsSpec {
  compaction?: import('../context-budget.ts').BudgetPolicy & {enabled?:boolean};
  retry?: { enabled?: boolean; maxRetries?: number; baseDelayMs?: number };
  /** Tests run without user/global settings files. */
  inMemory?: boolean;
  /** Allowlisted behavior settings of the active imported generation. */
  imported?: Readonly<Record<string, unknown>>;
}

export interface OpenSessionOptions {
  cwd: string;
  agentDir: string;
  sessionDir: string;
  /** Existing session file to resume; omitted for a new session. */
  sessionFile?: string;
  newSessionId?: string;
  parentSession?: string;
  modelRuntime: SdkModelRuntime;
  settings: SettingsSpec;
  resources: ResourceSpec;
  model?: SdkModel;
  thinking?: SdkThinkingLevel;
  /** Built-in tool allowlist; omitted means Pi defaults plus extension tools. */
  tools?: string[];
  /** In-memory, tool-less session that leaves no transcript (model access checks). */
  ephemeral?: boolean;
  inference?: {
    supported(model: SdkModel): boolean;
    update(progress: InferenceProgress): void;
    beforeSend?(model:SdkModel,signal:AbortSignal):Promise<void>;
    generation?(model:SdkModel,payload:unknown):void;
    metrics?(model:SdkModel,sample:import('./performance.ts').PerformanceSample,requestID:string):void;
    /** FIFO registry of single-slot services; slotKey returns the service's
     * slot only for models whose operator profile is one-request FIFO. */
    slots?: ModelSlotQueue;
    slotKey?(model: SdkModel): string | undefined;
  };
}

export interface OpenedSession {
  session: SdkSession;
  runtime: SdkSessionRuntime;
  diagnostics: string[];
  extensionErrors: Array<{ path: string; error: string }>;
  modelFallback?: string;
}

const compactionPolicies = new WeakMap<SdkSession, (settings: NonNullable<SettingsSpec['compaction']>) => void>();
/** Public SDK settings, applied to a live session without replacing its loop,
 * transcript, tools, model or Hub reservation. Reloads keep the same policy. */
export function setSessionCompaction(session: SdkSession, settings: NonNullable<SettingsSpec['compaction']>): void {
  const apply = compactionPolicies.get(session);
  if (!apply) throw new Error('Политика сжатия SDK не привязана к сессии.');
  apply(settings);
}

function sdkCompaction({thresholds:_profiles,...policy}:NonNullable<SettingsSpec['compaction']>){return policy;}
function settingsFor(options: OpenSessionOptions): SettingsManager {
  // Enki settings are canonical. In-memory storage also preserves these values
  // across SDK reload(), unlike applyOverrides on a disk-backed manager.
  // Imported behavior settings first; Enki-owned keys, telemetry policy and
  // the explicit empty resource lists always override them.
  return SettingsManager.inMemory({
    // Keys/values were allowlisted from the Pi settings schema by the planner and config.ts.
    ...(options.settings.imported ?? {}) as NonNullable<Parameters<typeof SettingsManager.inMemory>[0]>,
    ...(options.settings.compaction ? { compaction: sdkCompaction(options.settings.compaction) } : {}),
    ...(options.settings.retry ? { retry: options.settings.retry } : {}),
    enableAnalytics: false,
    packages: [], extensions: [], skills: [], prompts: [], themes: [],
  });
}

/**
 * An Enki transcript is a regular file inside the runtime-owned sessions store.
 * `shard` is the directory the record's folder maps to; shards are exactly one
 * level below the store root (SESSION_LAYOUT), so the root is its parent. The
 * check is deliberately about Enki's OWNERSHIP, not about one spelling of a
 * project path: an alias must never turn an Enki chat into an "external file".
 */
export function ownedSessionFile(file: string, shard: string): string {
  const root = fs.realpathSync(path.dirname(shard)), resolved = fs.realpathSync(file);
  if (fs.lstatSync(file).isSymbolicLink() || !resolved.startsWith(root + path.sep))
    throw new Error("Историю можно изменять только в рабочем хранилище Enki; сначала импортируйте внешний файл.");
  // Format check without a full parse: the header line carries the version.
  const headerLine = readHeaderLine(resolved);
  const header = headerLine ? (JSON.parse(headerLine) as { version?: number; type?: string }) : null;
  if (!header || header.type !== "session") throw new Error("Заголовок истории Pi повреждён.");
  if ((header.version ?? 1) !== 3)
    throw new Error("Старый формат Pi должен быть импортирован в рабочую копию до запуска.");
  if (fs.statSync(resolved).size >= ROTATE_BYTES) throw new Error('Для открытия большой истории требуется подготовка архива Enki.');
  openReadableSessionReader(resolved);
  return resolved;
}

export async function openAgentSession(options: OpenSessionOptions): Promise<OpenedSession> {
  if (![options.cwd, options.agentDir, options.sessionDir].every(path.isAbsolute)) throw new Error("Пути SDK должны быть абсолютными.");
  // Fail closed BEFORE any session exists: an unresolved imported binding for
  // this provider (or an unreadable authority) never reaches the network.
  const projection = configProjection(options.modelRuntime);
  projection?.assertAdmissible(options.model?.provider);
  const hostPrelude: SdkExtension[] = projection?.needsHeaders() ? [configHeaders(projection)] : [];
  fs.mkdirSync(options.agentDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(options.sessionDir, { recursive: true, mode: 0o700 });
  const cwd = fs.realpathSync(options.cwd);
  let activeSession: SdkSession | undefined;
  let compactionPolicy = options.settings.compaction;
  const factory: CreateAgentSessionRuntimeFactory = async (input) => {
    // Replacement commands stay inside the same Enki project. Switching project
    // is handled by the registry, with a fresh resource/access scope.
    if (fs.realpathSync(input.cwd) !== cwd) throw new Error("Нельзя сменить проект внутри активного SDK worker.");
    const settingsManager = settingsFor(options);
    // The SDK's default process profile is isolated at bootstrap. Public shell
    // factories preserve its normal execution/cancellation while restoring the
    // original project environment through the public spawnHook; SDK PI_SESSION_*
    // metadata and HOME pass through untouched. The SDK resolves the FIRST tool
    // registration and this prelude loads first, so ScopedResources removes any
    // of these names an explicit plugin/inline extension supplies: they are
    // fallbacks only and never mask a selected plugin override.
    const projectShells: SdkExtension = pi => {
      const spawnHook = <T extends { env: NodeJS.ProcessEnv }>(context: T): T =>
        ({ ...context, env: projectToolEnvironment(context.env) });
      for (const tool of [createBashToolDefinition(cwd, { spawnHook }), createPowerShellToolDefinition(cwd, { spawnHook })]) {
        const execute = tool.execute;
        pi.registerTool({
          ...tool,
          description: `${tool.description} Enki applies a ${DEFAULT_SHELL_TIMEOUT_SECONDS}-second timeout when omitted. For short diagnostics (SSH/SCP, HTTP probes), set an explicit 10–30 second tool timeout as well as connection limits. Set a justified longer timeout for builds or other long operations.`,
          parameters: { ...tool.parameters, properties: { ...tool.parameters.properties,
            timeout: { ...tool.parameters.properties.timeout, description: `Timeout in seconds; defaults to ${DEFAULT_SHELL_TIMEOUT_SECONDS}. Use 10–30 for short diagnostics. Set explicitly for longer tasks.` } } },
          execute: (id, input, signal, onUpdate, context) => execute.call(tool, id, withShellTimeout(input), signal, onUpdate, context),
        });
      }
    };
    const resourceLoader = new ScopedResources(cwd, options.agentDir, qualifiedResourceSpec(options.resources),
      [{ name: "<enki-host:project-shells>", factory: projectShells }, ...hostPrelude]);
    await resourceLoader.reload();
    let sessionManager = input.sessionManager;
    const target = sessionManager.getSessionFile();
    if (sessionManager.isPersisted() && target && !fs.existsSync(target)) {
      // Seed the real public header before handing the manager to the SDK. A
      // reopened manager is already flushed, so even its first user entry is
      // written immediately; no fake assistant or SDK-private flag is needed.
      if (fs.realpathSync(path.dirname(target)) !== fs.realpathSync(options.sessionDir)) throw new Error("Новая сессия вышла за рабочее хранилище Enki.");
      const header = sessionManager.getHeader(); if (!header) throw new Error("SDK не создал заголовок сессии.");
      const fd = fs.openSync(target, "wx", 0o600);
      try { fs.writeFileSync(fd, [header, ...sessionManager.getEntries()].map(value => JSON.stringify(value)).join("\n") + "\n"); fs.fsyncSync(fd); }
      finally { fs.closeSync(fd); }
      sessionManager = SessionManager.open(target, options.sessionDir, cwd);
    }
    const services: AgentSessionServices = { cwd, agentDir: options.agentDir,
      modelRuntime: options.modelRuntime, settingsManager, resourceLoader, diagnostics: [] };
    const selectedModel = activeSession?.model ?? options.model;
    const selectedThinking = activeSession?.thinkingLevel ?? options.thinking;
    // Pi 1.8 replays system-message deltas, NOT compaction.systemMessage,
    // to restore active tools. After rotation the initial declarations may
    // be in the archive. Fill only unmentioned defaults; never override an
    // explicit exclusion, a restricted loadout or a tool-free session.
    let tools = options.tools;
    const header = sessionManager.getHeader() as { enkiArchive?: unknown; enkiInactive?: string[] } | null;
    if (!tools && !options.ephemeral && header?.enkiArchive) {
      const mentioned = new Set<string>();
      for (const e of sessionManager.getBranch()) {
        if (e.type !== 'message' || e.message.role !== 'system') continue;
        for (const tool of [...(e.message.toolsAdded ?? []), ...(e.message.toolsRemoved ?? [])]) mentioned.add(tool.name);
      }
      const defaults = settingsManager.getDefaultTools() ?? ['read', 'bash', 'edit', 'write'];
      const inactive = new Set(header.enkiInactive ?? []);
      const modifiers = ['read', 'bash', 'edit', 'write'].filter(name => !mentioned.has(name) && defaults.includes(name))
        .map(name => `${inactive.has(name) ? '-' : '+'}${name}`);
      if (modifiers.length) tools = modifiers;
    }
    const created = await createAgentSession({ cwd, agentDir: options.agentDir,
      modelRuntime: options.modelRuntime, settingsManager, resourceLoader, sessionManager,
      ...(input.sessionStartEvent ? { sessionStartEvent: input.sessionStartEvent } : {}),
      ...(selectedModel ? { model: selectedModel } : {}),
      ...(selectedThinking ? { thinkingLevel: selectedThinking } : {}),
      ...(tools ? { tools } : {}),
      ...(options.ephemeral ? { noTools: "all" as const } : {}),
    });
    // The SDK's fixed 16k reserve was smaller than a local model's 32k answer.
    // Keep its OWN auto-compaction loop, but fit the reserve to the selected
    // model at every call (including tool continuations and model switches).
    const stream = created.session.agent.streamFunction;
    const retryLimit=settingsManager.getRetrySettings().maxRetries;
    const isAstra=(m:SdkModel)=>m.provider==='kz-codex' && m.api==='openai-responses' && m.id.endsWith('-astra') && !!loopbackEndpoint(m.baseUrl);
    const timing=astraTiming(settingsManager.getProviderRetrySettings().timeoutMs,options.settings.imported?.httpIdleTimeoutMs);
    const applyBudget = (model: SdkModel) => {
      const { reserveTokens, keepRecentTokens } = modelBudget(model, compactionPolicy);
      settingsManager.applyOverrides({ compaction: { ...sdkCompaction(compactionPolicy??{}), reserveTokens, keepRecentTokens } });
    };
    const applyPolicy = (policy: NonNullable<SettingsSpec['compaction']>) => {
      compactionPolicy = { ...policy };
      created.session.setAutoCompactionEnabled(policy.enabled !== false);
      // The SDK setter persists/rebuilds its settings. Apply the derived model
      // budget afterwards so that rebuild cannot restore an outdated reserve.
      if (created.session.model) applyBudget(created.session.model);
    };
    compactionPolicies.set(created.session, applyPolicy);
    if (compactionPolicy) applyPolicy(compactionPolicy);
    created.session.agent.streamFunction = (model, context, request) => {
      applyBudget(model);
      const astra=isAstra(model);
      settingsManager.applyOverrides({retry:{maxRetries:astra?Math.min(1,retryLimit):retryLimit}});
      if(astra)request={...request,timeoutMs:request?.timeoutMs??timing.first,maxRetries:0,fetch:request?.fetch??astraFetch(timing)};
      if (model.provider === 'hub-grok') request = { ...request, fetch: grokFetch(request?.fetch ?? globalThis.fetch, model.baseUrl) };
      if (options.inference) return stream(model, context, request);
      return stream(model, context, { ...request, onPayload: async (original, selected) => {
        const modified = await request?.onPayload?.(original, selected);
        return localInferencePayload(model, modified === undefined ? original : modified);
      } });
    };
    if (options.inference) {
      const observer = new InferenceObserver(options.inference.update);
      const stream = created.session.agent.streamFunction;
      let latest: { end(): void } | undefined;
      // A settled turn owns no engine slot; release whatever its last request
      // left behind (errors and stops never reach the stream's flush).
      created.session.subscribe(event => { if (event.type === 'agent_settled') { latest?.end(); latest = undefined; } });
      created.session.agent.streamFunction = (model, context, request) => {
        const supported = model.api === 'openai-completions' && options.inference!.supported(model);
        const collect=model.api==='openai-completions' && model.provider==='local-glimmer' && model.id==='muse-glimmer-1.5-30b-nvfp4' ? options.inference!.metrics : undefined;
        const slotKey = supported ? options.inference!.slotKey?.(model) : undefined;
        const queue = supported && slotKey !== undefined && options.inference!.slots
          ? { slots: options.inference!.slots, key: slotKey } : undefined;
        let observed: ReturnType<InferenceObserver['begin']> | undefined;
        const perform = request?.fetch ?? (isAstra(model)?astraFetch(timing):globalThis.fetch);
        // A restarted local model service or SSH tunnel is waited for once,
        // before any response byte, for EVERY API shape. Remote providers never
        // wait. This is the only retry here; tool actions are never repeated.
        const send = providerFetch(perform, model.baseUrl, { signal: request?.signal ?? undefined, wrap: value => (supported || collect) && observed ? observed.wrap(value) : value });
        return stream(model, context, { ...request,
          onPayload: async (original, selected) => {
            await options.inference!.beforeSend?.(model,request?.signal ?? AbortSignal.timeout(60_000));
            const modified = await request?.onPayload?.(original, selected);
            let payload = localInferencePayload(model, modified === undefined ? original : modified);
            if (supported || (model.api === 'openai-completions' && isLocalProvider(model.provider))) payload = stableTools(payload);
            if (supported && payload && typeof payload === 'object') payload = { ...payload, return_progress: true };
            options.inference!.generation?.(model,payload);
            observed?.end(); observed = observer.begin(payload, request?.signal, queue, collect ? (sample,id)=>collect(model,sample,id):undefined);
            latest = observed;
            return payload;
          },
          // The observer is optional and only for completions-shaped traffic;
          // the local-endpoint wait must also cover Responses models.
          ...{ fetch: (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => send(input, init) },
        });
      };
    }
    created.session.agent.streamFunction=recoverLocalSummary(created.session.agent.streamFunction);
    activeSession = created.session;
    return { ...created, services, diagnostics: [] };
  };
  const manager = options.ephemeral ? SessionManager.inMemory(cwd)
    : options.sessionFile ? SessionManager.open(ownedSessionFile(options.sessionFile, options.sessionDir), options.sessionDir, cwd)
    : SessionManager.create(cwd, options.sessionDir, { ...(options.newSessionId ? { id: options.newSessionId } : {}),
      ...(options.parentSession ? { parentSession: options.parentSession } : {}) });
  const created = await factory({ cwd, agentDir: options.agentDir, sessionManager: manager });
  const runtime = new AgentSessionRuntime(created.session, created.services, factory);
  return { session: created.session, runtime, diagnostics: [],
    extensionErrors: created.extensionsResult.errors, modelFallback: created.modelFallbackMessage };
}

/** Bind the Enki UI bridge so extension dialogs, notices and status reach clients. */
export async function bindSessionUi(session: SdkSession, ui: SdkUiContext, onError: (path: string, event: string, error: string) => void, bindings: Required<Pick<Parameters<SdkSession["bindExtensions"]>[0], "commandContextActions" | "abortHandler" | "shutdownHandler">>): Promise<void> {
  await session.bindExtensions({
    uiContext: ui,
    mode: "tui",
    ...bindings,
    onError: (error) => onError(error.extensionPath, error.event, error.error),
  });
}

/** Extensions get their documented session_shutdown before the session is dropped. */
export async function shutdownSession(session: SdkSession, reason: "quit" | "reload"): Promise<void> {
  try {
    await session.extensionRunner.emit({ type: "session_shutdown", reason });
  } finally {
    session.dispose();
  }
}

/** Read-only view of a persisted session file; never appends. */
export interface SessionReader {
  id: string;
  file: string | undefined;
  cwd: string;
  name: string | undefined;
  header: { id: string; timestamp: string; cwd: string; parentSession?: string } | null;
  /** Entries on the current branch, root → leaf, including compactions. */
  branch(): SdkEntry[];
  all(): SdkEntry[];
  leafId(): string | null;
}

export function readerFromManager(manager: SessionManager): SessionReader {
  const header = manager.getHeader();
  return {
    id: manager.getSessionId(),
    file: manager.getSessionFile(),
    cwd: manager.getCwd(),
    name: manager.getSessionName(),
    header: header ? { id: header.id, timestamp: header.timestamp, cwd: header.cwd, parentSession: header.parentSession } : null,
    branch: () => structuredClone(manager.getBranch()),
    all: () => structuredClone(manager.getEntries()),
    leafId: () => manager.getLeafId(),
  };
}

// Keep this exhaustive against the pinned SDK; new entry types need an explicit review.
const HISTORY_ENTRY_TYPES = {
  message: true, thinking_level_change: true, model_change: true, compaction: true,
  branch_summary: true, custom: true, custom_message: true, label: true, session_info: true,
  context_edit: true, usage: true,
} satisfies Record<SessionEntry['type'], true>;

function readEntries(file: string): { entries: FileEntry[]; header: { version?: number; cwd: string; id: string } } {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  let content: string;
  try {
    const before = fs.fstatSync(fd);
    if (!before.isFile()) throw new Error("История Pi не является обычным файлом.");
    if (before.size > 128 * 1024 * 1024)
      throw new Error(`История Pi слишком велика (${Math.round(before.size / 1024 / 1024)} МБ). Создайте ветку или новый чат: полное чтение ограничено 128 МБ.`);
    content = fs.readFileSync(fd, "utf8");
    const after = fs.fstatSync(fd);
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ino !== after.ino) throw new Error("История изменилась во время чтения.");
  } finally { fs.closeSync(fd); }
  const lines = content.split("\n").filter(line => line.trim());
  for (const line of lines) {
    const value: unknown = JSON.parse(line);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Строка истории Pi повреждена.");
  }
  const entries = parseSessionEntries(content);
  if (entries.length !== lines.length || entries[0]?.type !== "session") throw new Error("Заголовок истории Pi повреждён.");
  const header = entries[0];
  if (![1,2,3].includes(header.version ?? 1) || typeof header.cwd !== "string" || typeof header.id !== "string") throw new Error("Формат истории Pi не поддерживается.");
  const sourceHeader = { ...header };
  migrateSessionEntries(entries);
  const ids = new Map<string, SessionEntry>();
  for (const entry of entries.slice(1)) {
    if (entry.type === "session" || typeof entry.id !== "string" || ids.has(entry.id) || !(entry.parentId === null || ids.has(entry.parentId))) throw new Error("Дерево истории Pi повреждено.");
    if (!Object.hasOwn(HISTORY_ENTRY_TYPES, entry.type)) throw new Error("История содержит неподдерживаемый тип записи.");
    if (entry.type === 'context_edit') {
      const target = ids.get(entry.targetId);
      const editable = target?.type === 'custom_message' || (target?.type === 'message' &&
        ['user', 'assistant', 'toolResult'].includes(target.message.role));
      const content = entry.replacement?.content;
      if (!editable || (entry.replacement !== null && typeof content !== 'string' && !Array.isArray(content)))
        throw new Error('В истории Pi повреждена запись изменения контекста.');
    }
    if (entry.type === 'usage' && (typeof entry.kind !== 'string' || typeof entry.provider !== 'string' ||
      typeof entry.model !== 'string' || !entry.usage || typeof entry.usage !== 'object' || Array.isArray(entry.usage)))
      throw new Error('В истории Pi повреждена запись расхода токенов.');
    if (entry.type === "message") {
      const message = entry.message;
      if (!message || typeof message !== "object" || !["user", "assistant", "toolResult", "custom", "bashExecution", "system"].includes(message.role)) throw new Error("В истории Pi неизвестная роль сообщения.");
      if (message.role === "user" || message.role === "assistant" || message.role === "toolResult" || message.role === "custom" || message.role === "system") {
        if (typeof message.content !== "string" && !Array.isArray(message.content)) throw new Error("Содержимое сообщения Pi повреждено.");
      }
    }
    if ((entry.type === "compaction" || entry.type === "branch_summary") && typeof entry.summary !== "string") throw new Error("Выжимка истории Pi повреждена.");
    ids.set(entry.id, entry);
  }
  return { entries, header: sourceHeader };
}
export function validateTranscript(file: string): void { readEntries(file); }
export function openSessionReader(file: string, _sessionDir: string): SessionReader {
  // No SessionManager.open(): it repairs missing LF and rewrites old formats.
  const { entries, header } = readEntries(file);
  const reader = readerFromManager(SessionManager.inMemory(header.cwd, undefined, structuredClone(entries)));
  return { ...reader, file };
}

/** Tail window big enough for a readable history page and a fresh context. */
const WINDOW_BUDGET = 24 * 1024 * 1024;

/**
 * Reader for a transcript that is too large for the exhaustive parse: the
 * newest entries are loaded in order and the walk stops where the window ends.
 * The chat stays readable and branchable; older entries stay on disk untouched.
 */
function readBoundedEntries(file: string): { entries: FileEntry[]; header: { version?: number; cwd: string; id: string }; truncated: boolean } {
  const headerLine = readHeaderLine(file);
  if (!headerLine) throw new Error("Заголовок истории Pi повреждён.");
  const header = JSON.parse(headerLine) as { type?: string; version?: number; cwd?: string; id?: string };
  if (header.type !== "session" || typeof header.cwd !== "string" || typeof header.id !== "string")
    throw new Error("Заголовок истории Pi повреждён.");
  const window = scanTail(file, WINDOW_BUDGET).lines;
  const entries: FileEntry[] = [];
  for (const line of window) {
    let value: unknown;
    try { value = JSON.parse(line); } catch { throw new Error("Строка истории Pi повреждена."); }
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Строка истории Pi повреждена.");
    const entry = value as FileEntry;
    if (entry.type === "session") continue;
    entries.push(entry);
  }
  // Keep only the newest parent chain that is fully inside the window.
  const byId = new Map((entries as { id: string; parentId?: string | null }[]).map(entry => [entry.id, entry]));
  if (byId.size !== entries.length) throw new Error('В истории Pi повторяется идентификатор.');
  const newest = entries.at(-1) as unknown as { id: string } | undefined;
  const chain: FileEntry[] = [];
  let cursor = newest ? byId.get(newest.id) : undefined;
  const seen = new Set<string>();
  while (cursor) {
    if (seen.has(cursor.id)) throw new Error('В истории Pi обнаружен цикл.');
    seen.add(cursor.id); chain.push(cursor as unknown as FileEntry);
    cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
  }
  chain.reverse();
  return { entries: chain, header: { version: header.version ?? 3, cwd: header.cwd, id: header.id }, truncated: true };
}

function readerFrom(entries: FileEntry[], header: { version?: number; cwd: string; id: string }, file: string): SessionReader {
  const reader = readerFromManager(SessionManager.inMemory(header.cwd, undefined, structuredClone(entries)));
  return { ...reader, file };
}

export function sessionReaderOf(session: SdkSession): SessionReader {
  return readerFromManager(session.sessionManager);
}

/** Read paths (history, branch) use the bounded reader for oversized files:
 * refusing to open a 129 MB chat left the user with no way to continue. */
export function openReadableSessionReader(file: string): SessionReader {
  const size = fs.statSync(file).size;
  if (size <= FULL_READ_BUDGET) return openSessionReader(file, "");
  const { entries, header } = readBoundedEntries(file);
  return readerFrom([{ type: "session", ...header } as FileEntry, ...entries], header, file);
}

/**
 * Listing metadata for one transcript. Small files keep the exhaustive read;
 * a large one is summarised from a bounded head (real first message, used as a
 * title) and a bounded tail (proof the file still parses), so a chat that grew
 * past the full-read budget no longer disappears from the folder.
 */
function sessionFileInfo(file: string, cwd: string, sessionDir: string): SdkSessionInfo {
  const stat = fs.statSync(file);
  if (stat.size <= FULL_READ_BUDGET) {
    const reader = openSessionReader(file, sessionDir);
    const messages = reader.all().filter(entry => entry.type === "message");
    const texts = messages.flatMap(entry => entry.type === "message" && entry.message.role === "user" ?
      typeof entry.message.content === "string" ? [entry.message.content] : entry.message.content.flatMap(block => block.type === "text" ? [block.text] : []) : []);
    return { path: file, id: reader.id, cwd, name: reader.name, parentSessionPath: reader.header?.parentSession,
      created: new Date(reader.header?.timestamp ?? 0), modified: stat.mtime,
      messageCount: messages.length, firstMessage: texts[0] ?? "", allMessagesText: texts.join("\n") };
  }
  const headerLine = readHeaderLine(file);
  const header = headerLine ? (JSON.parse(headerLine) as { id?: unknown; cwd?: unknown; timestamp?: unknown; parentSession?: unknown }) : null;
  if (!header || typeof header.id !== "string" || typeof header.cwd !== "string") throw new Error("Заголовок истории Pi повреждён.");
  const head = scanHead(file, HEAD_BUDGET);
  const tail = scanTail(file, TAIL_BUDGET);
  if (!head.length && !tail.lines.length) throw new Error("Строка истории Pi повреждена.");
  let firstMessage = "";
  for (const line of [...head, ...tail.lines]) {
    let value: unknown;
    try { value = JSON.parse(line); } catch { continue; }
    const entry = value as { type?: string; message?: { role?: string; content?: unknown } };
    if (entry.type !== "message" || entry.message?.role !== "user") continue;
    const content = entry.message.content;
    const textValue = typeof content === "string" ? content
      : Array.isArray(content) ? content.flatMap(block => (block as { type?: string; text?: string }).type === "text" ? [String((block as { text?: string }).text ?? "")] : []).join("\n") : "";
    if (textValue.trim()) { firstMessage = textValue; break; }
  }
  const count = (lines: string[]) => lines.filter(line => line.includes('"type":"message"')).length;
  return { path: file, id: header.id, cwd, name: undefined, parentSessionPath: typeof header.parentSession === "string" ? header.parentSession : undefined,
    created: new Date(typeof header.timestamp === "string" ? header.timestamp : 0), modified: stat.mtime,
    messageCount: count(head) + count(tail.lines), firstMessage, allMessagesText: firstMessage };
}

export async function listSessionFiles(cwd: string, sessionDir: string): Promise<SdkSessionInfo[]> {
  if (!fs.existsSync(sessionDir)) return [];
  const result: SdkSessionInfo[] = [];
  for (const entry of fs.readdirSync(sessionDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
    const file = path.join(sessionDir, entry.name);
    // One unreadable/corrupt file stays on disk untouched; it must not hide
    // every other transcript of this folder from adoption.
    let info: SdkSessionInfo;
    try { info = sessionFileInfo(file, cwd, sessionDir); } catch { continue; }
    if (info.cwd !== cwd) continue;
    result.push(info);
  }
  return result;
}

/**
 * Branch a session into a new file containing the path root → `leafId`.
 * The source file is opened by a dedicated manager that never appends to it.
 */
export function branchSessionFile(sourceFile: string, sessionDir: string, leafId: string | null, cwd: string, newId: string): string {
  const source = openReadableSessionReader(sourceFile), all = source.all();
  const byId = new Map(all.map(entry => [entry.id, entry]));
  const branch: SdkEntry[] = []; let next = leafId;
  while (next !== null) {
    const entry = byId.get(next); if (!entry) throw new Error("Сообщение не найдено в истории Pi.");
    branch.unshift(entry); next = entry.parentId;
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(newId)) throw new Error("Неверный идентификатор ветки.");
  fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
  const file = path.join(sessionDir, `${Date.now()}_${newId}.jsonl`);
  const fd = fs.openSync(file, "wx", 0o600);
  try { fs.writeFileSync(fd, [{ type: "session", version: 3, id: newId, timestamp: new Date().toISOString(), cwd, parentSession: sourceFile }, ...branch].map(value => JSON.stringify(value)).join("\n") + "\n"); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
  return file;
}

export type SeedMessage = SdkUserMessage | SdkAssistantMessage | SdkToolResultMessage;

/**
 * Create a new persisted session pre-filled with converted messages (legacy
 * continuation). Returns the file and the entry id of every appended message.
 * The caller owns a new staging directory. Persist the public header first,
 * then reopen the real SDK manager so empty/user-only histories are durable too.
 */
export function seedSession(cwd: string, sessionDir: string, id: string, intro: { customType: string; text: string; details: unknown },
  messages: SeedMessage[]): { file: string; entryIds: string[] } {
  if (!path.isAbsolute(cwd) || !path.isAbsolute(sessionDir) || !/^[A-Za-z0-9_-]{1,200}$/.test(id))
    throw new Error("Некорректная область нового продолжения.");
  const manager = SessionManager.create(cwd, sessionDir, { id });
  const file = manager.getSessionFile();
  const header = manager.getHeader();
  if (!file || !header || header.id !== id || fs.realpathSync(path.dirname(file)) !== fs.realpathSync(sessionDir))
    throw new Error("SDK не создал корректный заголовок продолжения.");
  const descriptor = fs.openSync(file, "wx", 0o600);
  try { fs.writeFileSync(descriptor, JSON.stringify(header) + "\n"); fs.fsyncSync(descriptor); }
  finally { fs.closeSync(descriptor); }
  const persisted = SessionManager.open(file, sessionDir, cwd);
  persisted.appendCustomMessageEntry(intro.customType, intro.text, true, intro.details);
  const entryIds = messages.map(message => persisted.appendMessage(message));
  syncOwnedFile(file);
  return { file, entryIds };
}

/** Cold reset must not initialize providers, tools or an agent just to append a boundary. */
export function appendColdReset(file: string, sessionDir: string, id: string, summary: string): void {
  const target = ownedSessionFile(file, sessionDir);
  const { header } = readEntries(target);
  if (header.id !== id) throw new Error('Идентификатор истории не совпадает с чатом.');
  const manager = SessionManager.open(target, sessionDir);
  if (!manager.getLeafId()) throw new Error('Контекст уже пуст.');
  manager.appendCompaction(summary, null, 0, { context_reset: true });
  syncOwnedFile(target);
}

/** Append-only recovery entries for a session that has no live worker. */
export function appendRecoveryToolResult(file: string, sessionDir: string, result: { toolCallId: string; toolName: string; text: string }): string {
  const manager = SessionManager.open(ownedSessionFile(file, sessionDir), sessionDir);
  return manager.appendMessage({
    role: "toolResult",
    toolCallId: result.toolCallId,
    toolName: result.toolName,
    content: [{ type: "text", text: result.text }],
    isError: true,
    timestamp: Date.now(),
  });
}

export function findModel(runtime: SdkModelRuntime, providerID: string, modelID: string): SdkModel | undefined {
  return runtime.getModel(providerID, modelID);
}

export interface CatalogProvider {
  id: string;
  name: string;
  baseUrl?: string;
  configured: boolean;
  models: SdkModel[];
}

/** Static snapshot of every known provider/model and whether auth is configured. */
export function catalogSnapshot(runtime: SdkModelRuntime): CatalogProvider[] {
  return runtime.getProviders().map((provider) => ({
    id: provider.id,
    name: provider.name,
    ...(provider.baseUrl ? { baseUrl: provider.baseUrl } : {}),
    configured: runtime.hasConfiguredAuth(provider.id),
    models: [...runtime.getModels(provider.id)],
  }));
}

/** Private request material for read-only access discovery. Never a protocol DTO.
 * Skip command-backed/config auth: listing models must not execute a configured
 * API-key command. Explicit model requests retain the SDK's normal semantics. */
export async function catalogueRequest(runtime: SdkModelRuntime, model: SdkModel, signal: AbortSignal): Promise<{ baseURL: string; headers: Record<string, string>; subscription: boolean } | null> {
  configProjection(runtime)?.assertAdmissible(model.provider);
  const status = runtime.getProviderAuthStatus(model.provider);
  if (!status.configured || !["stored", "runtime", "environment", "models_json_key", "fallback"].includes(status.source ?? "")) return null;
  const commandHeaders = (value: unknown): boolean => !!value && typeof value === "object" && Object.values(value).some(v => typeof v === "string" && v.trimStart().startsWith("!"));
  const registered = runtime.getRegisteredProviderConfig(model.provider);
  if (commandHeaders(model.headers) || commandHeaders(registered?.headers)) return null;
  const file = modelConfigPaths.get(runtime);
  if (file && fs.existsSync(file)) {
    try {
      if (fs.statSync(file).size > 4 * 1024 * 1024) return null;
      const providers = JSON.parse(fs.readFileSync(file, "utf8")).providers;
      const config = providers?.[model.provider];
      if (commandHeaders(config?.headers) || commandHeaders(config?.modelOverrides?.[model.id]?.headers)
        || commandHeaders(config?.models?.find((m: { id?: string }) => m.id === model.id)?.headers)) return null;
    } catch { return null; }
  }
  const resolved = await runtime.getAuth(model, { signal });
  if (!resolved) return null;
  const headers: Record<string, string> = {};
  if (resolved.auth.apiKey) {
    if (model.api === "anthropic-messages") { headers["x-api-key"] = resolved.auth.apiKey; headers["anthropic-version"] ??= "2023-06-01"; }
    else if (model.api === "google-generative-ai") headers["x-goog-api-key"] = resolved.auth.apiKey;
    else headers.Authorization = `Bearer ${resolved.auth.apiKey}`;
  }
  for (const [name, value] of Object.entries(resolved.auth.headers ?? {})) {
    for (const k of Object.keys(headers)) if (k.toLowerCase() === name.toLowerCase()) delete headers[k];
    if (value !== null) headers[name] = value;
  }
  for (const [name, value] of configProjection(runtime)?.headersFor(model.provider, model.id) ?? []) {
    for (const k of Object.keys(headers)) if (k.toLowerCase() === name.toLowerCase()) delete headers[k];
    if (value !== null) headers[name] = value;
  }
  return { baseURL: resolved.auth.baseUrl ?? model.baseUrl, headers, subscription: runtime.isUsingSubscription(model.provider) };
}

export async function refreshCatalog(runtime: SdkModelRuntime, signal: AbortSignal): Promise<string[]> {
  const result = await runtime.refresh({ allowNetwork: true, signal });
  return [...result.errors.entries()].map(([provider, error]) => `${provider}: ${error.message}`.slice(0, 300));
}
export async function refreshCredentialSnapshot(runtime: SdkModelRuntime, signal: AbortSignal): Promise<void> {
  await runtime.refresh({ allowNetwork: false, signal });
}

export function modelThinkingLevels(model: SdkModel): string[] {
  return getSupportedThinkingLevels(model);
}

export function trustStore(agentDir: string): { get(cwd: string): boolean | null; set(cwd: string, decision: boolean | null): void } {
  const store = new ProjectTrustStore(agentDir);
  return { get: (cwd) => store.get(cwd), set: (cwd, decision) => store.set(cwd, decision) };
}

export type SdkUsageSnapshot = { tokens: number | null; contextWindow: number; percent: number | null };

export function contextUsage(session: SdkSession): SdkUsageSnapshot | undefined {
  return session.getContextUsage();
}

/** Conservative per-image allowance; providers bill images far above chars/4. */
export const IMAGE_TOKEN_ALLOWANCE = 1_600;

/** max(SDK chars/4 estimate, own content estimate + image allowance). Image
 * payload bytes are never counted as text; each image block gets the allowance. */
export function estimateMessageTokens(message: SdkMessage): number {
  let images = 0;
  const body = (message as { content?: unknown }).content ?? message;
  const text = JSON.stringify(body, (_key, value: unknown) => {
    if (value && typeof value === "object" && (value as { type?: unknown }).type === "image") { images++; return "[image]"; }
    return value;
  }) ?? "";
  const own = Math.ceil(text.length / 4) + images * IMAGE_TOKEN_ALLOWANCE;
  let sdk = 0;
  try { sdk = estimateTokens(message); } catch { sdk = 0; }
  return Math.max(own, Number.isFinite(sdk) && sdk > 0 ? sdk : 0);
}

export interface SessionContextEstimate {
  /** Public SDK getContextUsage().tokens; null when unknown (e.g. right after compaction). */
  usage: number | null;
  /** System prompt + active tool schemas + current context messages, estimated. */
  estimate: number;
  system: number;
  tools: number;
  messages: number;
  /** Conservative input tokens of the next request: max(usage, estimate). */
  tokens: number;
}

/** What the NEXT request carries, from bounded public SDK data only. Throws
 * when no finite estimate exists; unknown must never mean "fits". */
export function estimateSessionContext(session: SdkSession, target: {provider:string; id:string; api:string} | undefined = session.model): SessionContextEstimate {
  const raw = session.getContextUsage()?.tokens;
  const usage = typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? raw : null;
  const system = Math.ceil((session.systemPrompt ?? "").length / 4);
  const names = session.getActiveToolNames();
  const active = new Set(cadRoute(target) ? names.filter(cadTool) : names);
  const tools = session.getAllTools().filter(tool => active.has(tool.name))
    .reduce((sum, tool) => sum + Math.ceil(JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.parameters }).length / 4), 0);
  // SDK 1.8 persists the system transcript, but its current prompt and
  // active tools were already counted above. Do not count them twice.
  const messages = session.messages.reduce((sum, message) => sum + (message.role === "system" ? 0 : estimateMessageTokens(message)), 0);
  const estimate = system + tools + messages;
  if (!Number.isFinite(estimate) || estimate < 0) throw new Error("Не удалось оценить размер контекста по данным SDK.");
  return { usage, estimate, system, tools, messages, tokens: Math.max(usage ?? 0, estimate) };
}
