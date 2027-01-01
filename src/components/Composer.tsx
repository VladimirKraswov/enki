import {WorkerPanel} from './WorkerPanel';
import {AttachmentChip} from "./AttachmentChip";
import { typingAttributes } from "../input/typing";
import { RuntimeStartupStatus } from './RuntimeStartupStatus';
import { localEfforts } from '../state/modelChoice';
import { modelServices, isSwitching } from "../models/services";
import { compactModelName } from "../models/display";
import { availablePickerModels, chatPickerSections, withCurrentSelection } from "../models/picker";
import { ResidentChoice } from './ResidentChoice';
import { ModelSwitchStatus } from "./ModelSwitchStatus";
import { ModelSelectionDialog } from "./ModelSelectionDialog";
import { HostPicker } from "./WorkspacePicker";
import { ContextMeter } from "./ContextMeter";
import {WorkshopBoard,useWorkshopBoard} from './WorkshopBoard';
import { PendingCorrections } from "./PendingCorrections";
import { VoiceInput } from "./VoiceInput";
import { accessOptions, type AccessMode } from "../state/access";
import { Icon } from "./Icon";
import { activePluginUi } from "../agent/runtime/pluginUi/active";
import { SelectMenu } from "./SelectMenu";
import { stopSpeech } from '../voice/tts';
import { lazy, Suspense, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { store, useAppSelector, useAppState } from "../state/store";
import { attachmentDrafts, attachmentScope } from "../attachments/drafts";
import { fileKind, LARGE_PASTE_THRESHOLD, pastedTextFile } from "../attachments/prepare";
import { ZipActions } from './ZipActions';
import { enabled } from '../attachments/modules';
import { supportedMedia } from "../attachments/mediaAnalysis";
import { filesFromNativeDrop, nativeDropTargetsQuestion } from "../attachments/native-drop";
import { isAbsoluteLocalPath, normalizeLocalPath, pathBasename, pathIsWithin } from "../util/paths";
import { openFileInput, registerComposer } from "../attachments/composerBridge";
import { isTauri } from "@tauri-apps/api/core";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { readFile, stat } from "@tauri-apps/plugin-fs";
import { deepseekPeakStatus, formatUntilCheap } from "../usage/peak";
import type { SessionDiffFile } from "../api/types";
import { sessionPatchFiles } from "../state/chatReducer";

const PromptQueue = lazy(() => import("./PromptQueue").then(m => ({default: m.PromptQueue})));

export function ChangeSummary({sessionId, directory, revision}: {sessionId: string | null; directory: string | null; revision: number}) {
  const [files, setFiles] = useState<SessionDiffFile[] | null>(null);
  // The composer is on screen while the runtime is still connecting: a restored
  // chat has an id and a directory before `store.client` exists. Reading the
  // client there threw, and the uncaught error unmounted the whole window.
  const {connected} = useAppSelector(s => ({connected: s.connection.phase === "connected"}));
  useEffect(() => {
    let live = true;
    setFiles(null);
    if (!sessionId || !directory || !connected) return () => { live = false; };
    const client = store.maybeBackend()?.client;
    if (!client) return () => { live = false; };
    const controller = new AbortController();
    void client.sessionDiff(sessionId, directory, controller.signal).then(result => {
      if (live && client === store.maybeBackend()?.client && sessionId === store.state.activeSessionId && directory === store.state.directory) setFiles(result);
    }).catch(() => { if (live) setFiles(null); });
    return () => { live = false; controller.abort(); };
  }, [sessionId, directory, revision, connected]);
  if (!sessionId || !files) return null;
  const root = normalizeLocalPath(directory ?? '').replace(/^\/private(?=\/)/, '');
  const toRelative = (value: string) => {
    const clean = normalizeLocalPath(isAbsoluteLocalPath(value) ? value : `${directory}/${value}`).replace(/^\/private(?=\/)/, '');
    return pathIsWithin(clean, root) && clean !== root ? clean.slice(root.length + (root.endsWith('/') ? 0 : 1)) : clean.replace(/^\/+/, '');
  };
  const known = new Set(files.map(file => toRelative(file.file)));
  const missingPatchFiles = new Set(sessionPatchFiles(store.state.chat.sessions[sessionId]).map(toRelative).filter(file => !known.has(file)));
  const fileCount = files.length + missingPatchFiles.size;
  if (fileCount === 0) return null;
  // "+0 −0" next to 171 files is not a fact: it means the line counts are
  // unknown (patch-only entries, binary or oversized new files). Show them only
  // when they are real, and say so in the label instead of inventing zeros.
  const measured = files.filter(file => typeof (file.additionsTotal ?? file.additions) === "number");
  const additions = measured.reduce((n, file) => n + (file.additionsTotal ?? file.additions ?? 0), 0);
  const deletions = measured.reduce((n, file) => n + (file.deletionsTotal ?? file.deletions ?? 0), 0);
  const withStats = measured.length > 0 && missingPatchFiles.size === 0;
  const partial = measured.length > 0 && measured.length < files.length;
  const volume = withStats ? `, добавлено ${additions}, удалено ${deletions}` : ", объём строк неизвестен";
  return <button className="composer-change-summary" type="button" onClick={() => store.setLayout({rightOpen: true, rightTab: "changes"})}
    title={withStats ? undefined : "Часть изменений пришла патчами без статистики строк — откройте панель изменений"}
    aria-label={`Открыть изменения: ${fileCount} файлов${volume}`}>
    Изменено {fileCount} {fileCount === 1 ? 'файл' : fileCount < 5 ? 'файла' : 'файлов'}
    {measured.length > 0 && <> <span>+{additions}</span> <em>−{deletions}</em>{partial ? '…' : null}</>}
  </button>;
}

/** A file the runtime already stores for the edited queue item: metadata only, never fetched. */
function KeptAttachmentChip({ file, onRemove, disabled }: { file: { name: string; size: number }; onRemove: () => void; disabled: boolean }) {
  return <div className="attachment-chip attachment-chip-kept" title="Уже сохранён в очереди">
    <Icon name="file" size={18}/>
    <span title={file.name}>{file.name}</span><small>{file.size < 1024 * 1024 ? `${Math.max(1, Math.ceil(file.size / 1024))} КБ` : `${(file.size / 1024 / 1024).toFixed(1)} МБ`}</small>
    <button type="button" disabled={disabled} aria-label={`Убрать ${file.name}`} onClick={onRemove}><Icon name="close" size={14}/></button>
  </div>;
}

export function Composer() {
  const s = useAppState();
  const activeQueue = s.activeSessionId ? s.queues[s.activeSessionId] : undefined;
  const pendingCorrections = useMemo(() => (activeQueue?.corrections ?? [])
    .filter(item => !activeQueue?.items.some(queued => queued.commandId === item.id)), [activeQueue]);
  const visibleSteering = useMemo(() => {
    const slot = s.activeSessionId ? s.chat.sessions[s.activeSessionId] : undefined;
    if (!slot) return [];
    return slot.messageOrder.flatMap(messageID => {
      const parts = (slot.partsByMessage[messageID] ?? []).map(partID => slot.parts[partID]).filter(Boolean);
      if (!parts.some(part => part.metadata?.arvelaSteering === 1)) return [];
      const text = parts.filter(part => part.type === "text" && !part.synthetic).map(part => part.text ?? "").join("\n").trim();
      const createdAt = slot.messages[messageID]?.time.created;
      return text && typeof createdAt === "number" ? [{ text, createdAt }] : [];
    });
  }, [s.activeSessionId, s.chat.sessions]);
  const switches = useSyncExternalStore(modelServices.subscribe, modelServices.snapshot);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [attachmentError, setAttachmentError] = useState("");
  const [attachmentProgress, setAttachmentProgress] = useState("");
  const [dragging, setDragging] = useState(false);
  const [voiceActive, setVoiceActive] = useState(false);
  useEffect(()=>{ if(voiceActive)stopSpeech(); },[voiceActive]);
  // Peak-hours hint refreshes once a minute so the "cheaper in …" countdown stays honest.
  const [priceNow, setPriceNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setPriceNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  const scope = attachmentScope(s.prefs.workspaceKey ?? s.prefs.endpoint, s.directory, s.activeSessionId);
  const attachments = useSyncExternalStore(attachmentDrafts.subscribe, () => attachmentDrafts.snapshot(scope));
  const kinds = new Set(attachments.map(fileKind));
  const modules = s.prefs.fileModules;
  const speech = (kinds.has('audio') && enabled(modules,'audio')) || (kinds.has('video') && enabled(modules,'video'));
  const draft = store.getDraft();
  const finishPrefix = '/finish ';
  const finishEnabled = draft.startsWith(finishPrefix);
  const finishWithoutGoal = draft.trim() === '/finish';
  const queueEdit = store.getQueueEdit();
  // Original files of the edited queue item that are still kept (removal is applied atomically).
  const kept = queueEdit ? store.editKeptFiles() : [];
  const choice = store.getModelChoice();
  const switchContext = s.activeSessionId ?? `@draft:${s.directory}`;
  const switchState = choice ? modelServices.statusFor(choice.providerID, choice.modelID, switchContext, store.engineIdFor()) : undefined;
  const switchError = choice ? modelServices.errorFor(choice.providerID, choice.modelID, switchContext, store.engineIdFor()) : undefined;
  const switching = isSwitching(switchState);
  const providers = store.configuredProvidersWithModels();
  const session = store.activeSession() ?? null;
  const changeRevision = s.activeSessionId ? (s.chat.sessionPatched[s.activeSessionId] ?? 0) + (s.chat.sessions[s.activeSessionId]?.patchRevision ?? 0) : 0;
  const archive = !!session && store.isLegacySession(session.id);
  const continuing = !!session && store.isArchiveContinuing(session.id);
  const status = session
    ? store.activityStatus(session.id)
    : s.ui.sending
      ? { type: "busy" as const }
      : { type: "idle" as const };
  // The conversation view may already have a newer streaming status than the
  // sidebar activity snapshot. Never hide Stop while either reports work.
  const liveStatus=session?s.chat.sessions[session.id]?.status:undefined;
  const busy=(value:typeof status)=>value?.type === "busy" || value?.type === "retry" || value?.type === "waiting";
  const running = busy(status)||busy(liveStatus);
  const shared=useWorkshopBoard(session?.workshop?session.id:undefined);
  // The engine that will run the prompt decides readiness, not OpenCode alone.
  const connected = store.engineReady();

  useEffect(() => {
    let cancelled = false;
    setAttachmentError(""); setAttachmentProgress("");
    void attachmentDrafts.ensure(scope).catch(error => { if (!cancelled) setAttachmentError(String(error)); });
    return () => { cancelled = true; };
  }, [scope]);
  // Files from a chooser belong to the chat it was opened for, even if the user
  // switched chats while the native dialog was open.
  const chooserScope = useRef<string | null>(null);
  const addFiles = (files: File[], target = scope) => {
    if (!files.length) return;
    if (s.ui.sending) { if (scopeRef.current === target) setAttachmentError("Дождитесь подтверждения текущего запроса, затем добавьте файлы."); return; }
    if (scopeRef.current === target) setAttachmentError("");
    void attachmentDrafts.add(target, files).catch(error => { if (scopeRef.current === target) setAttachmentError(error instanceof Error ? error.message : String(error)); });
  };
  const addFilesRef = useRef(addFiles);
  addFilesRef.current = addFiles;
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const removeFile = (id: string) => {
    const target = scope;
    setAttachmentError('');
    void store.removeDraftAttachment(id).catch(error => {
      if (scopeRef.current === target) setAttachmentError(error instanceof Error ? error.message : String(error));
    });
  };
  const openChooser = () => {
    if (store.state.ui.sending) return false;
    chooserScope.current = scopeRef.current;
    return openFileInput(fileInputRef.current);
  };
  useEffect(() => registerComposer({
    scope: () => scopeRef.current,
    openFiles: openChooser,
    focus: () => textareaRef.current?.focus(),
  }), []);
  useEffect(() => {
    if (!isTauri()) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void getCurrentWebview().onDragDropEvent(event => {
      if (event.payload.type === "enter" || event.payload.type === "over") { setDragging(true); return; }
      setDragging(false);
      if (event.payload.type !== "drop") return;
      if (nativeDropTargetsQuestion(event.payload.position) || store.state.ui.mediaAnalysis) return;
      const target = scopeRef.current;
      const paths = event.payload.paths;
      if (paths.length === 1 && supportedMedia(paths[0])) {
        store.setUi({ mediaAnalysis: { path: paths[0], scope: target } });
        return;
      }
      void filesFromNativeDrop(event.payload.paths, stat, readFile)
        .then(files => { if (!disposed) addFilesRef.current(files, target); })
        .catch(error => { if (!disposed && scopeRef.current === target) setAttachmentError(error instanceof Error ? error.message : String(error)); });
    }).then(stop => { if (disposed) stop(); else unlisten = stop; })
      .catch(error => { if (!disposed) setAttachmentError(`Не удалось включить перетаскивание файлов: ${String(error)}`); });
    return () => { disposed = true; unlisten?.(); };
  }, []);
  useEffect(() => {
    const over = (event: DragEvent) => {
      if (!Array.from(event.dataTransfer?.types ?? []).includes("Files")) return;
      event.preventDefault(); setDragging(true);
    };
    const drop = (event: DragEvent) => {
      if (!Array.from(event.dataTransfer?.types ?? []).includes("Files")) return;
      if (event.defaultPrevented) return;
      event.preventDefault(); setDragging(false); addFilesRef.current(Array.from(event.dataTransfer?.files ?? []));
    };
    const leave = (event: DragEvent) => { if (!event.relatedTarget) setDragging(false); };
    window.addEventListener("dragover", over); window.addEventListener("drop", drop); window.addEventListener("dragleave", leave);
    return () => { window.removeEventListener("dragover", over); window.removeEventListener("drop", drop); window.removeEventListener("dragleave", leave); };
  }, []);

  // One executing agent (bundled runtime); the id only scopes model-service state.
  const engineId = store.engineIdFor();
  const selectionScope = `${scope}/${engineId}`;
  const selectionScopeRef = useRef(selectionScope);
  selectionScopeRef.current = selectionScope;
  const selectionTicket = useRef(0), refreshTicket = useRef(0);
  const [selection, setSelection] = useState<{ providerID: string; modelID: string; label: string; pending: boolean; error: string; progress?: string; canReset?: boolean } | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState("");
  useEffect(() => { selectionTicket.current++; refreshTicket.current++; setSelection(null); setRefreshError(""); setRefreshing(false); }, [selectionScope]);
  useEffect(() => () => { selectionScopeRef.current = ""; selectionTicket.current++; refreshTicket.current++; }, []);

  const modelList = useMemo(() => withCurrentSelection(
    chatPickerSections(availablePickerModels(providers, s.connectedProviderIds,
      (provider, model) => modelServices.manages(provider, model) && modelServices.visible(provider, model, engineId)), providers, s.connectedProviderIds)
      .filter(m => modelServices.visible(m.providerID, m.modelID, engineId))
      .map(m => ({ ...m, label: compactModelName(m.label) })),
    providers, choice),
  [providers, s.connectedProviderIds, switches.revision, engineId, choice?.providerID, choice?.modelID]);

  const refreshModels = async () => {
    if (refreshing) return;
    const expected = selectionScope;
    const ticket = ++refreshTicket.current;
    setRefreshing(true); setRefreshError("");
    try { await store.refreshModelCatalog(); }
    catch (error) { if (selectionScopeRef.current === expected && ticket === refreshTicket.current) setRefreshError(error instanceof Error ? error.message : String(error)); }
    finally { if (selectionScopeRef.current === expected && ticket === refreshTicket.current) setRefreshing(false); }
  };
  const selectModel = async (providerID: string, modelID: string, resetContext = false) => {
    const expected = selectionScope;
    const ticket = ++selectionTicket.current;
    const label = modelList.find(m => m.providerID === providerID && m.modelID === modelID)?.label ?? modelID;
    setSelection({ providerID, modelID, label, pending: true, error: "" });
    try {
      const variants = store.modelInfo(providerID, modelID)?.variants;
      const same=choice?.providerID===providerID && choice.modelID===modelID;
      const effort=same && choice?.variant ? choice.variant : localEfforts(providerID,modelID)?.initial ?? (variants?.medium ? 'medium' : null);
      await store.selectModel(providerID, modelID, effort, undefined, progress => {
        if (selectionScopeRef.current === expected && ticket === selectionTicket.current) setSelection(value => value ? {...value, progress} : value);
      }, resetContext);
      if (selectionScopeRef.current === expected && ticket === selectionTicket.current) setSelection(null);
    } catch (error) {
      // The runtime names the allowed recoveries for this failure; «сбросить
      // контекст» appears only when it actually offers that path.
      const canReset = resetContext
        || (error instanceof Error && (error as Error & { transitionRecovery?: string[] }).transitionRecovery?.includes("reset_context") === true);
      if (selectionScopeRef.current === expected && ticket === selectionTicket.current) setSelection({ providerID, modelID, label, pending: false, error: error instanceof Error ? error.message : String(error), canReset });
    }
  };

  const mismatch=choice && !archive && !running && !store.currentHost() && (s.activeSessionId||choice.providerID==='local-qwen4')
    ? modelServices.mismatch(choice.providerID,choice.modelID,engineId) : undefined;
  const profile=choice&&localEfforts(choice.providerID,choice.modelID);
  const variantOptions = store.effortOptions().filter(v=>!profile||profile.levels.includes(v));
  const invalidEffort=!!(profile && choice?.variant && !profile.levels.includes(choice.variant));

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "0px";
    el.style.height = `${Math.min(el.scrollHeight + 8, 240)}px`;
  }, [draft]);

  const [zipPending,setZipPending] = useState(false);
  const correct = () => {
    if(!running||!connected||archive||switching||queueEdit||zipPending||s.ui.sending||finishEnabled||draft.trim()==='/finish')return;
    setAttachmentError('');
    void store.steerDraft(store.getDraft(),attachments).then(ok=>{
      if(!ok&&scopeRef.current===scope&&!store.state.ui.sendError)setAttachmentError('Уточнение не принято. Черновик сохранён.');
    });
  };
  const send = () => {
    if (shared.blocked || mismatch || switching || selection?.pending || invalidEffort) return;
    if (zipPending) return;
    if (archive) return;
    const text = store.getDraft();
    if (text.trim() === '/finish') return;
    // s.ui.sending also blocks a second Enter while the first request awaits acknowledgement.
    if (queueEdit) {
      if ((!text.trim() && !attachments.length && !kept.length) || s.ui.sending) return;
      void store.applyQueueEdit(text, attachments);
      return;
    }
    if ((!text.trim() && !attachments.length) || s.ui.sending || !connected) return;
    if (running) {
      const target = scope;
      setAttachmentError("");
      void store.enqueueWithAttachments(text, attachments).then(accepted => {
        if (!accepted && scopeRef.current === target && !store.state.ui.sendError)
          setAttachmentError("Не удалось добавить запрос в очередь. Проверьте модель и лимит в 20 сообщений.");
      }).catch(error => { if (scopeRef.current === target) setAttachmentError(String(error)); });
      return;
    }
    // The store owns the draft lifecycle: on accept it removes exactly the submitted
    // revision; on failure the draft was never touched — nothing to lose or silently resend.
    setAttachmentError("");
    void store.sendPrompt(text, attachments, label => { if (scopeRef.current === scope) setAttachmentProgress(label); });
  };

  return (
    <div className="composer-wrap">
      {session?.workshop&&<WorkshopBoard {...shared}/>}
      {selection && <ModelSelectionDialog {...selection}
        question={selection.pending && s.activeSessionId
          ? Object.values(s.chat.questions).find(q => q.sessionID === s.activeSessionId)?.questions[0]?.question ?? null : null}
        status={modelServices.statusFor(selection.providerID, selection.modelID, undefined, engineId)}
        onClose={() => { selectionTicket.current++; setSelection(null); }} onRetry={() => void selectModel(selection.providerID, selection.modelID)}
        onReset={selection.canReset ? () => void selectModel(selection.providerID, selection.modelID, true) : undefined}/>}
      {!connected && !store.currentHost() && <RuntimeStartupStatus progress={s.connection.startup} error={s.connection.error} onRetry={() => void store.retryConnection()}/>}
      {!connected && store.currentHost() && (
        <div className="offline-banner" role="alert">
          <span>Нет связи со средой выполнения Enki. Черновики и история сохранены.</span>
          <button onClick={() => void store.retryConnection()}>
            Проверить снова
          </button>
        </div>
      )}
      {archive && session && <div className="archive-composer-notice" role="note">
        <div><strong>Этот чат доступен только для чтения</strong>
          <p>Откройте рабочее продолжение с этой историей. Черновик и вложения перенесутся; запрос не отправится автоматически.</p></div>
        <button type="button" className="btn" aria-label="Продолжить чат" disabled={!connected || continuing || s.ui.runtimeLoading}
          onClick={() => void store.continueLegacySession(session)}>
          {continuing ? "Открываю продолжение…" : "Продолжить чат"}
        </button>
      </div>}
      {s.ui.sendError && (
        <div className="composer-error" role="alert">
          {s.ui.sendError}
        </div>
      )}
      {attachmentError && <div className="composer-error" role="alert">{attachmentError}</div>}
      {!selection?.pending && switchState && (switching || switchState.error) && <ModelSwitchStatus state={switchState}
        modelName={modelList.find(m => m.modelID === (switchState.target_model ?? switchState.active_model))?.label
          ?? compactModelName(switchState.target_model ?? switchState.active_model ?? "Модель")}/>}
      {mismatch && choice && connected && !selection?.pending && <ResidentChoice selected={choice} mismatch={mismatch} models={modelList}
        disabled={s.ui.sending||switching||shared.blocked} choose={(provider,model)=>void selectModel(provider,model)}/>}
      {invalidEffort && <div className="composer-error" role="alert">Выберите доступный уровень рассуждения для этой модели.</div>}
      {switchError && !switchState?.error && <div className="composer-error" role="alert">{switchError}</div>}
      {attachmentProgress && <div className="workspace-progress" role="status">{attachmentProgress}</div>}
      <PendingCorrections items={pendingCorrections}
        connected={connected && s.connection.streamState === "open"} visible={visibleSteering}
        onAction={(command, action) => void store.correctionAction(command, action)}/>
      {store.getQueue().length > 0 && (
        <Suspense fallback={null}><PromptQueue attachments={attachments} removeFile={removeFile} focusEditor={() => textareaRef.current?.focus()} switching={switching}/></Suspense>
      )}
      {s.ui.workspacePreparing && (
        <div className="workspace-progress" role="status">
          Подготовка рабочего места чата…
        </div>
      )}
      {queueEdit && <div className="queue-edit-heading" role="status">
        <span>Редактирование запроса в очереди</span>
        <button type="button" disabled={s.ui.sending} onClick={() => void store.cancelQueueEdit()}>Отмена</button>
      </div>}
      {s.activeSessionId && s.directory && !archive && <WorkerPanel key={s.activeSessionId+':'+s.directory} id={s.activeSessionId} directory={s.directory} running={running}
        models={modelList.filter(m=>!m.disabled).map(m=>({value:`${m.providerID}/${m.modelID}`,label:m.label}))}/>}
      <ChangeSummary sessionId={s.activeSessionId} directory={s.directory} revision={changeRevision}/>
      <div className={`composer ${dragging ? "composer-drop-target" : ""} ${voiceActive ? "composer-voice-active" : ""}`}>
        {dragging && <div className="composer-drop-label">Перетащите файлы сюда</div>}
        {attachments.length > 0 && <div className="attachment-routes">
          {(kinds.has('pdf') || (kinds.has('office') && enabled(modules,'office'))) && <small>На устройстве: извлечение текста.{kinds.has('pdf') && enabled(modules,'pdf') && ' Для визуальной модели — также изображения страниц PDF.'}</small>}
          {kinds.has('office') && !enabled(modules,'office') && <small>Извлечение текста Office отключено.</small>}
          {kinds.has('archive') && <small>ZIP: оригинал сохраняется на компьютере агента.{enabled(modules,'archive') && ' Оглавление читается локально.'}</small>}
          {speech && <small>Звук отправится в настроенный сервис распознавания, текст и доступные кадры — модели. Для локальной расшифровки выберите «Разбор аудио и видео».</small>}
          {kinds.has('audio') && !enabled(modules,'audio') && <small>Для аудио выберите «Разбор аудио и видео»: распознавание аудиовложений отключено.</small>}
          {kinds.has('video') && !enabled(modules,'video') && <small>Видео: только кадры, без распознавания речи.</small>}
          {kinds.has('unsupported') && <small>Неизвестный формат. Сохраните файл как текст, PDF или ZIP.</small>}
        </div>}
        {!!attachments.length && !queueEdit && !s.ui.sending && <ZipActions key={scope+attachments.map(f=>f.id).join(',')} scope={scope} files={attachments} disabled={s.ui.sending} onPending={setZipPending}/>}
        {(attachments.length > 0 || kept.length > 0) && <div className="attachment-list" aria-label="Вложения">
          {queueEdit && kept.map(file => <KeptAttachmentChip key={`kept:${file.id}`} file={file} disabled={s.ui.sending} onRemove={() => void store.removeQueuedAttachment(queueEdit.id, file.id)}/>)}
          {attachments.map(file => <AttachmentChip key={file.id} file={file} disabled={s.ui.sending} onRemove={() => removeFile(file.id)}/>)}</div>}
        <textarea
          ref={textareaRef}
          aria-label="Сообщение"
          placeholder="Работайте с Enki"
          {...typingAttributes(s.prefs?.typing)}
          value={draft}
          disabled={s.ui.workspacePreparing || switching || !!selection?.pending}
          onChange={(e) => store.setDraft(e.target.value)}
          // An IME composition is never sent to (or overwritten by) the shared plugin draft.
          onCompositionStart={() => activePluginUi.setComposing(true)}
          onCompositionEnd={() => activePluginUi.setComposing(false)}
          onBlur={() => activePluginUi.setComposing(false)}
          onPaste={event => {
            const files = Array.from(event.clipboardData.files);
            if (!files.length) files.push(...Array.from(event.clipboardData.items).filter(item => item.kind === "file").map(item => item.getAsFile()).filter((file): file is File => !!file));
            if (files.length) { event.preventDefault(); addFiles(files); return; }
            const value = event.clipboardData.getData("text/plain");
            if (value.length >= LARGE_PASTE_THRESHOLD) { event.preventDefault(); addFiles([pastedTextFile(value)]); }
          }}
          onKeyDown={(e) => {
            if (
              e.key === "Enter" &&
              !e.shiftKey &&
              !e.nativeEvent.isComposing
            ) {
              e.preventDefault();
              if(running&&!queueEdit&&(e.ctrlKey||e.metaKey))correct();else send();
            }
          }}
        />
        {running&&!queueEdit&&!archive&&!voiceActive&&!finishEnabled&&draft.trim()!=='/finish'&&(!!draft.trim()||attachments.length>0)&&
          <button type="button" className="btn small composer-correct" aria-label="Скорректировать сейчас"
            title="Передать на ближайший шаг агента без остановки инструмента"
            disabled={!connected||switching||s.ui.sending||zipPending} onClick={correct}>Скорректировать сейчас</button>}
        <div className="composer-bar">
          <div className="composer-controls-left">
            <button className="composer-plus" aria-label="Открыть команды" title="Команды и действия" onClick={() => store.setUi({paletteOpen: true})}>
              <Icon name="command" size={19} />
            </button>
            <input ref={fileInputRef} type="file" multiple hidden disabled={s.ui.sending} aria-label="Выбрать файлы" onChange={event => {
              addFiles(Array.from(event.currentTarget.files ?? []), chooserScope.current ?? scope);
              chooserScope.current = null; event.currentTarget.value = "";
            }}/>
            <button className="composer-plus" type="button" disabled={s.ui.sending || switching || !!selection?.pending} aria-label="Приложить файлы" title="Приложить файлы" onClick={openChooser}><Icon name="file" size={18}/></button>
            <button className="btn small composer-finish-goal" type="button" aria-pressed={finishEnabled}
              title="Агент составит план и продолжит по нему без таймера. Действует только для этого сообщения."
              disabled={s.ui.sending || s.ui.workspacePreparing}
              onClick={() => { store.setDraft(finishEnabled ? draft.slice(finishPrefix.length) : finishPrefix + draft); textareaRef.current?.focus(); }}>
              До конца
            </button>
            <SelectMenu
              label="Режим доступа"
              className={store.getAccessMode() === "full" ? "composer-access-full" : "composer-access"}
              icon={store.getAccessMode() === "full" ? "shield" : undefined}
              // Also while a tool waits for permission: the runtime re-decides that call by the new mode.
              disabled={!store.accessChangeAllowed() || !connected}
              value={store.getAccessMode()}
              options={[
                ...accessOptions,
                ...(store.getAccessMode() === "custom" ? [{value: "custom", label: "Свои разрешения", detail: "Правила этой сессии"}] : []),
                ...(s.activeSessionId && s.directory ? [{value: "revoke", label: "Отозвать запомненные разрешения", detail: "Только для этого чата"}] : []),
              ]}
              onChange={(mode) => {
                if (mode === "revoke") void store.revokeAccessGrants();
                else if (mode !== "custom") void store.setAccessMode(mode as AccessMode);
              }}
            />
          </div>
          <div className="composer-controls-right">
          <SelectMenu
            label="Модель"
            className="composer-model-picker"
            disabled={running || s.ui.sending || switching || !!selection?.pending}
            value={choice ? `${choice.providerID}/${choice.modelID}` : ""}
            fallbackLabel={s.modelCatalogChecking ? "Проверка доступных моделей…" : choice
              ? compactModelName(store.modelInfo(choice.providerID, choice.modelID)?.name ?? choice.modelID)
              : "Выберите доступную модель"}
            options={modelList.map((m) => {
              const peak = !m.disabled && m.providerID === "deepseek" ? deepseekPeakStatus(priceNow) : null;
              return {
                value: `${m.providerID}/${m.modelID}`,
                label: m.label,
                detail: m.detail,
                section: m.section,
                disabled: m.disabled,
                peak: peak?.peak && peak.untilMs != null ? { note: `дешевле через ${formatUntilCheap(peak.untilMs)}` } : undefined,
              };
            })}
            onRefresh={() => void refreshModels()}
            refreshing={refreshing || s.modelCatalogChecking === true}
            refreshError={refreshError}
            onChange={(value) => {
              const [providerID, ...rest] = value.split("/");
              const modelID = rest.join("/");
              void selectModel(providerID, modelID);
            }}
          />
          {variantOptions.length > 0 && (
            <SelectMenu
              label="Усилие рассуждения"
              className="composer-effort-picker"
              disabled={switching || !!selection?.pending}
              value={choice?.variant ?? profile?.initial ?? ""}
              options={[
                ...(profile?[]:[{ value: "", label: "По умолчанию" }]),
                ...variantOptions.map((v) => ({
                  value: v,
                  label: v==='xhigh'?'XHigh':v.charAt(0).toUpperCase() + v.slice(1),
                })),
              ]}
              onChange={(v) =>
                choice &&
                store.setModelChoice(
                  choice.providerID,
                  choice.modelID,
                  v || null,
                )
              }
            />
          )}
          </div>
          <div className="composer-actions">
          <VoiceInput disabled={!connected || switching || !!selection?.pending || s.ui.workspacePreparing} onActiveChange={setVoiceActive} />
          {((running && session) || s.ui.sending) && (
            <button
              className="stop-btn"
              onClick={() => running && session ? void store.stopSession(session.id) : store.cancelPreparation()}
              aria-label={running ? "Остановить сессию" : "Отменить подготовку"}
              title={running ? "Остановить сессию" : "Отменить подготовку"}
            >
              <Icon name="stop" size={14} />
            </button>
          )}
          {(!!queueEdit || !running || !!draft.trim() || attachments.length > 0) && <button
            className="send-btn"
            aria-label={queueEdit ? "Применить изменения" : running ? "Добавить в очередь" : "Send prompt"}
            title={queueEdit ? "Применить изменения к запросу в очереди" : undefined}
            disabled={
              shared.blocked || !!mismatch || archive || switching || !!selection?.pending || invalidEffort ||
              (!queueEdit && !connected) ||
              zipPending || finishWithoutGoal || (!draft.trim() && !attachments.length && !kept.length) ||
              s.ui.sending ||
              s.ui.workspacePreparing ||
              s.ui.runtimeLoading
            }
            onClick={send}
          >
            <Icon name={queueEdit ? "check" : running ? "plus" : "arrow"} size={19} />
          </button>}
          </div>
        </div>
      </div>
      <div className="composer-footer">
        {!s.activeSessionId ? (
          <HostPicker />
        ) : (
          <span
            title={`Инструменты выполняются: ${store.hostLabel()} · ${s.directory}`}
          >
            <Icon name={store.currentHost() ? "server" : "monitor"} size={13} />
            {store.hostLabel()}
          </span>
        )}
        <span
          className="workspace-caption"
          title={
            s.directory ??
            "Для нового чата будет создана отдельная рабочая папка"
          }
        >
          <Icon name={store.isProjectless() ? "chat" : "folder"} size={13} />
          {store.isProjectless()
            ? "Без проекта"
            : s.directory ? pathBasename(s.directory) : undefined}
        </span>
        <ContextMeter blocked={switching || !!selection?.pending}/>
        {s.activeSessionId && <button className="browser-task-toggle" aria-label="Браузерная задача" aria-pressed={store.browserTaskActive()} disabled={running || s.ui.sending}
          title="Отдельный профиль: меньше рассуждений для обычных действий; усилие можно изменить вручную. Разрешения агента сохраняются."
          onClick={() => store.setBrowserTask(!store.browserTaskActive())}><Icon name="browser" size={13}/>{store.browserTaskActive() ? "Браузер · профиль" : "Браузерная задача"}</button>}

        <span className="spacer" />
        <span className="composer-keyboard-hint">
          {running&&!queueEdit?'Enter — в очередь':'Enter ↵'}{" "}
          <span className="optional-hint">· Shift+Enter новая строка</span>
        </span>
      </div>
    </div>
  );
}
