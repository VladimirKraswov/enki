import { useStreamStalled } from "./useStreamStalled";
import {ResultLinks} from './ResultLinks';
import {correctionPair, turnImageResults} from "../images/results";
import {imageJobRefs} from "../images/jobs";
import { imageReference } from '../../src-tauri/resources/agent/src/policy/image-reference';
import { partsPresentation, selectedMessageParts } from '../chat/presentation';
import type { AppState } from '../state/types';
import { groupToolActivities } from '../chat/activity';
import { connectedMcp, usedSkills } from '../chat/skills';
import { latestCheckpoint, toolActivitySummary } from '../chat/activity';
import { executionEvidence, executionLabel, type ExecutionEvidence } from '../chat/execution';
import { lazy, Suspense, memo, useEffect, useId, useMemo, useRef, useState } from "react";
import { attachmentParts } from '../attachments/archive';
import type {
  AssistantMessage,
  MessagePart,
  PermissionRequest,
  UserMessage,
} from "../api/types";
import { store, useAppState, useAppSelector } from "../state/store";
const Markdown = lazy(() => import("./Markdown").then(m => ({ default: m.Markdown })));
import { Speaker } from './Speech';
import { CopyButton } from "./CopyButton";
import { sessionSources } from "../state/taskContext";
import { AttachmentThumbnail, AttachmentViewer } from "./AttachmentViewer";
import { MessageEdit } from "./MessageEdit";
import { answerText, finalAnswer, stepCountLabel, turnMetrics, visibleParts } from "../chat/turns";
import { exactTime, messageTime } from "../chat/time";
import { describeMessageError, isAbortedError, isModelConnectionError } from "../chat/errors";
import { ModelConnectionCheck } from "./ModelConnectionCheck";
import { ToolActivity } from "./ToolActivity";
import { awaitingImageJob, ImageCardPlaceholder, ImageProgress } from "./ImageProgress";
const GeneratedImages = lazy(() => import("./GeneratedImages"));
const ImageJobs = lazy(() => import("./ImageJobProgress").then(m => ({default: m.ImageJobs})));
const OutputLimitNotice = lazy(() => import("./OutputLimitNotice"));

function MessageTimestamp({value}:{value:number}) {
 return value>0?<time dateTime={new Date(value).toISOString()} title={exactTime(value)}>{messageTime(value)}</time>:null;
}

export function Fold({
  label,
  children,
  tone,
  right,
  defaultOpen = false,
  spinner,
}: {
  label: React.ReactNode;
  children: React.ReactNode;
  tone?: "reasoning" | "tool";
  right?: React.ReactNode;
  defaultOpen?: boolean;
  spinner?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className={`fold${open ? " open" : ""}${tone ? ` ${tone}` : ""}`}>
      <button
        className="fold-head"
        aria-expanded={open}
        onClick={e => {
          e.currentTarget.dispatchEvent(new Event('conversation-disclosure', {bubbles:true}));
          setOpen(v => !v);
        }}
      >
        <span className="tw">▶</span>
        <span
          style={{
            flex: "0 1 auto",
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
          }}
        >
          {label}
        </span>
        {spinner && <span className="tool-spinner" aria-label="Выполняется" />}
        {right}
      </button>
      {open && <div className="fold-body">{children}</div>}
    </div>
  );
}

function truncate(s: string, n = 6000): string {
  return s.length > n ? `${s.slice(0, n)}\n… truncated (${s.length} chars)` : s;
}

import { exchangeLabel } from '../chat/workView';
import { WebPreview } from './WebPreview';
export const ToolPartView = memo(function ToolPartView({
  part, evidence = "active",
}: {
  part: MessagePart; evidence?: ExecutionEvidence;
}) {
  const st = part.state ?? { status: "pending" as const };
  const running = st.status === "running" || st.status === "pending";
  const elapsed = st.time?.end && st.time?.start ? Math.max(0, st.time.end - st.time.start) : null;
  const dur = elapsed === null ? null : elapsed < 100 ? '<0,1 с' : `${(elapsed / 1000).toFixed(1)} с`;
  const fields = st.input && typeof st.input === 'object' ? st.input as Record<string, unknown> : {};
  const description = typeof fields.description === 'string' && fields.description.trim() ? fields.description : st.title;
  const label = (
    <>
      <span className="tool-name">{exchangeLabel(part) ?? part.tool ?? "tool"}</span>
      {description ? <span> {description}</span> : null}
      {st.status === "error" && <span className="tool-state-error"> — ошибка</span>}
      {running && <span className="tool-state-run"> — {executionLabel(evidence)}</span>}
    </>
  );
  return (
    <>
    {part.tool==='web_preview'&&st.status==='completed'&&<WebPreview output={st.output}/>}
    <Fold
      label={label}
      tone="tool"
      spinner={running && evidence === "active"}
      right={running && evidence === "active" && st.time?.start
        ? <span className="tool-duration"><ToolActivity state={st} tool={part.tool}/></span>
        : dur ? <span className="tool-duration">{dur}</span> : undefined}
      defaultOpen={st.status === "error"}
    >
      {!awaitingImageJob(st, part.tool) && imageJobRefs([part]).length === 0 && <ImageProgress state={st} tool={part.tool} />}
      <ToolDetails state={st} />
    </Fold></>

  );
});

// Fold does not mount its children while closed: avoid serializing large tool inputs on navigation.
function ToolDetails({state: st}: {state: NonNullable<MessagePart['state']>}) {
  const input =
    st.input === undefined
      ? ""
      : typeof st.input === "string"
        ? st.input
        : JSON.stringify(st.input, null, 2);
  return <>
      {input && (
        <>
          <div style={{ color: "var(--text-faint)", marginBottom: 3 }}>
            input
          </div>
          <pre>{truncate(input)}</pre>
        </>
      )}
      {st.output ? (
        <>
          <div style={{ color: "var(--text-faint)", margin: "6px 0 3px" }}>
            result
          </div>
          <pre>{truncate(st.output)}</pre>
        </>
      ) : null}
      {st.error ? (
        <>
          <div style={{ color: "var(--err)", margin: "6px 0 3px" }}>error</div>
          <pre style={{ color: "var(--err)" }}>
            {truncate(String(st.error))}
          </pre>
        </>
      ) : null}
  </>;
}

function ToolActivityGroup({parts, label, evidence}: {parts: MessagePart[]; label: string; evidence?: ExecutionEvidence}) {
  const errors = parts.filter(part => part.state?.status === 'error').length;
  const running = parts.some(part => part.state?.status === 'running' || part.state?.status === 'pending');
  return <Fold label={<>{label}{errors > 0 && <span className="tool-state-error"> · ошибок {errors}</span>}</>}
    tone="tool" spinner={running && evidence === 'active'} defaultOpen={errors > 0}>
    <div className="tool-activity-list">{parts.map(part => <ToolPartView key={part.id} part={part} evidence={evidence}/>)}</div>
  </Fold>;
}

export function PartView({ part, evidence }: { part: MessagePart; evidence?: ExecutionEvidence }) {
  switch (part.type) {
    case "text":
      if (part.ignored || part.synthetic) return null;
      return part.text ? <Suspense fallback={<div className="md-loading" role="status" aria-label="Загружается форматирование ответа" />}><Markdown source={part.text} /></Suspense> : null;
    case "reasoning":
      return part.text ? (
        <Fold label="Размышления" tone="reasoning">
          <div style={{ whiteSpace: "pre-wrap", color: "var(--text-dim)" }}>
            {part.text}
          </div>
        </Fold>
      ) : null;
    case "tool":
      return <ToolPartView part={part} evidence={evidence} />;
    case "step-finish":
      return null;
    case "patch":
      return (
        <Fold label={<span>изменения применены</span>}>
          Изменения файлов записаны в сводку изменений сессии.
        </Fold>
      );
    case "retry":
      return (
        <div className="msg-meta finish-note">
          Повтор…{" "}
          {String((part.metadata as { message?: string })?.message ?? "")}
        </div>
      );
    case "compaction":
      return <div className="msg-meta">Контекст сжат</div>;
    default:
      return null;
  }
}

/** Connection state through the same selector the rest of the render uses, so a
 * short reconnect does not repaint tool statuses as unconfirmed. */
const selectStreamHealth = (s: AppState) => ({ state: s.connection.streamState, since: s.connection.streamDownSince });
function useConnectionStalled(): boolean {
  const { state, since } = useAppSelector(selectStreamHealth);
  return useStreamStalled(state, since);
}

function usePartsPresentation(sessionId: string, messageIds: readonly string[], stalled: boolean) {
  const select = useMemo(() => partsPresentation(sessionId, messageIds,
    () => store.activityStatus(sessionId)?.type,
    // The runtime event stream is the only live evidence that a tool still runs.
    // A reconnect shorter than the grace period is not an outage: only a stalled
    // stream may mark unfinished calls as unconfirmed.
    s => s.connection.phase === "connected" && !s.connection.statusError && !stalled,
  ), [sessionId, messageIds, stalled]);
  return useAppSelector(select);
}

export const AssistantMessageView = memo(function AssistantMessageView({
  sessionId,
  message,
  active = false,
  historicalError = false,
  foldTrace = false,
}: {
  sessionId: string;
  message: AssistantMessage;
  active?: boolean;
  /** A later assistant step already continued this turn. */
  historicalError?: boolean;
  foldTrace?: boolean;
}) {
  const ids = useMemo(() => [message.id], [message.id]);
  const stalled = useConnectionStalled();
  const snapshot = usePartsPresentation(sessionId, ids, stalled);
  const parts = visibleParts(snapshot.parts);
  const { status, connected } = snapshot;
  const terminal = !!message.time.completed && !["tool-calls", "tool_calls"].includes(message.finish ?? "");
  // Session activity belongs to the current turn. A pending tool preserved in
  // older history must not start spinning again when the next request begins.
  const evidence = executionEvidence(terminal || !active, status === "busy" || status === "retry", connected, snapshot.waitingForUser);
  const running = !message.time.completed && evidence === "active";
  const errText = message.error && !historicalError ? describeMessageError(message.error) : null;
  const finishBad =
    message.finish &&
    !["stop", "end_turn", "stop_sequence", "tool-calls", "tool_calls"].includes(
      message.finish,
    );
  return (
    <div className="msg-assistant" data-scroll-anchor={`message:${message.id}`}>
      {groupToolActivities(parts).map(item => item.kind === 'tools'
        ? <div hidden={foldTrace} key={`tools:${item.parts[0]?.id}`} data-scroll-anchor={`part:${item.parts[0]?.id}`}>
          {item.parts.length === 1 ? <ToolPartView part={item.parts[0]} evidence={evidence}/> : <ToolActivityGroup parts={item.parts} label={item.label} evidence={evidence}/>}
        </div>
        : <div hidden={foldTrace && item.part.type === 'reasoning'} key={item.part.id} data-scroll-anchor={`part:${item.part.id}`}><PartView part={item.part} evidence={evidence} /></div>)}
      {running && parts.length === 0 && (
        <div className="status-line">
          <span className="tool-spinner" /> Работаю…
        </div>
      )}
      {errText && (
        <div className="msg-error" role="alert">
          {errText}
          {isModelConnectionError(message.error) && message.providerID && message.modelID &&
            <ModelConnectionCheck providerID={message.providerID} modelID={message.modelID} agent={store.isPiSession(sessionId) ? "pi" : "opencode"} />}
        </div>
      )}
      {(message.finish === "length" || (message.error as {name?:string} | undefined)?.name === "MessageOutputLengthError")
        ? <Suspense fallback={<div className="msg-meta finish-note" role="status">Достигнут лимит ответа модели.</div>}>
          <OutputLimitNotice sessionId={sessionId} message={message} parts={parts}/>
        </Suspense>
        : finishBad && !message.error && <div className="msg-meta finish-note" role="status">Завершено со статусом: {message.finish}</div>}


    </div>
  );
});

/** A turn owns one footer. Mount folded history on demand; preserve visited step state. */
export const AssistantTurnView = memo(function AssistantTurnView({sessionId, messages, active = false, partial = false, progressState, progressKey}: {
  sessionId: string; messages: AssistantMessage[]; active?: boolean; partial?: boolean;
  progressState?: Record<string, boolean>; progressKey?: string;
}) {
  const regionId = useId();
  const ids = useMemo(() => messages.map(m => m.id), [messages]);
  const stalled = useConnectionStalled();
  const snapshot = usePartsPresentation(sessionId, ids, stalled);
  const visited = useRef(new Set<string>());
  const last = messages[messages.length - 1];
  const parts = snapshot.parts.filter(p => p.messageID === last.id);
  const hasFinal = finalAnswer(last, parts);
  // Keep readable updates visible; opt in to the underlying work trace.
  const [expanded, setExpanded] = useState(() => (progressKey ? progressState?.[progressKey] : undefined) ?? (!active && !last.summary && !hasFinal));
  useEffect(() => { if (progressState && progressKey) progressState[progressKey] = expanded; }, [progressState, progressKey, expanded]);
  const progress = hasFinal ? messages.slice(0, -1) : messages;
  const allParts = snapshot.parts;
  // Retries may report different transport errors after completed tools or a
  // partial answer. Group only the terminal streak for this provider/model;
  // never drop its message parts or merge failures across a successful step.
  let firstFailed = messages.length;
  while (firstFailed > 0) {
    const candidate = messages[firstFailed - 1];
    if (!candidate.time.completed || candidate.providerID !== last.providerID || candidate.modelID !== last.modelID
      || !isModelConnectionError(candidate.error)) break;
    firstFailed--;
  }
  const repeatedConnectionFailures = messages.length - firstFailed > 1 ? messages.slice(firstFailed) : [];
  const groupedIds = new Set(repeatedConnectionFailures.map(m => m.id));
  const steps = messages.filter(m => !groupedIds.has(m.id) || allParts.some(p => p.messageID === m.id &&
    (p.type === 'file' || visibleParts([p]).length > 0)));
  // A later successful step proves recovery; merely receiving another retry
  // does not. Keep every original diagnostic in a disclosure, not as a row of
  // current red alerts interleaved with successful tools.
  const productiveSteps = new Set(allParts.filter(p => p.type === 'tool' || p.type === 'text' && !!p.text?.trim()).map(p => p.messageID));
  const recoveredFailures = messages.filter((m, index) => isModelConnectionError(m.error)
    && messages.slice(index + 1).some(next => next.providerID === m.providerID && next.modelID === m.modelID
      && !next.error && !!next.time.completed && productiveSteps.has(next.id)));
  const recoveredIds = new Set(recoveredFailures.map(m => m.id));
  const generated = turnImageResults(allParts);
  const imageJobs = imageJobRefs(allParts);
  const imageUrls = generated.flatMap(result => result.images.map(image => image.url));
  const paired = correctionPair(generated);
  const awaitingJob = active && !imageJobs.length && !generated.length && allParts.some(part => part.type === 'tool' && awaitingImageJob(part.state, part.tool));
  const actions = allParts.filter(p => p.type === 'tool').length;
  const written = new Set(allParts.filter(p => p.type === 'text' && !p.synthetic && !p.ignored && p.text?.trim()).map(p => p.messageID));
  const notes = progress.filter(m => !m.summary && written.has(m.id));
  const newestNote = notes[notes.length - 1]?.id;
  const checkpoint = active && !newestNote ? latestCheckpoint(allParts) : undefined;
  const activitySummary = active ? [] : toolActivitySummary(allParts.filter(p => p.state?.status === 'completed'));
  const skills = usedSkills(allParts);
  const mcp = connectedMcp(allParts);
  const errors = allParts.filter(p => p.type === 'tool' && p.state?.status === 'error').length;
  const metrics = turnMetrics(messages);
  const terminal = !!last.time.completed && last.finish !== 'tool-calls' && last.finish !== 'tool_calls';
  // The live phase (and any request for user input) belongs to ExecutionCard.
  const label = last.summary ? 'Сжатие контекста' : notes.length > 1 ? 'Предыдущие шаги и подробности' : 'Ход работы';
  const toggle = () => {
    // Explicit disclosure is reader navigation, not new streaming content to follow to the tail.
    document.getElementById(regionId)?.dispatchEvent(new Event('conversation-disclosure', {bubbles:true}));
    setExpanded(v => !v);
  };
  return <section className="assistant-turn" aria-label="Ответ ассистента">
    {skills.length > 0 && <ul className="turn-skill-badges" aria-label="Подключённые навыки">
      {skills.map(skill => <li className="turn-skill-badge" key={skill.name} title={skill.name}>
        <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round"><path d="M4 2h5l3 3v9H4zM9 2v3h3M6 8h4m-4 3h4" /></svg>
        <span>Навык: <strong>{skill.title}</strong></span>
      </li>)}
    </ul>}
    {mcp.length > 0 && <ul className="turn-skill-badges" aria-label="Подключения по задаче">
      {mcp.map(service => <li className="turn-skill-badge" key={service.id} title={service.id}>
        <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3"><path d="M6 2v3m4-3v3M4 5h8v2a4 4 0 0 1-8 0zM8 11v3"/></svg><span>MCP: <strong>{service.title}</strong></span>
      </li>)}
    </ul>}
    {progress.length > 0 && <button className="turn-progress-toggle" data-scroll-anchor={`disclosure:${progressKey ?? messages[0].id}`} aria-expanded={expanded} aria-controls={regionId} onClick={toggle}>
      <span className={`turn-chevron${expanded ? ' expanded' : ''}`} aria-hidden>›</span>
      <span>{label}</span>{active ? checkpoint && <span className="turn-count turn-activity-summary">{checkpoint}</span> : actions > 0 && <span className="turn-count turn-activity-summary">{activitySummary.join(' · ') || `${actions} действий`}</span>}
      {partial && expanded && <span className="turn-count">Показана часть истории</span>}
      {errors > 0 && (expanded || (!active && !hasFinal)) && <span className="turn-tool-errors">Ошибок инструментов: {errors}</span>}
    </button>}
    <div id={regionId} className="turn-content">
      {recoveredFailures.length > 0 && <details className="msg-meta recovered-model-errors">
        <summary>Связь с моделью восстановлена после временных сбоев: {recoveredFailures.length}. Работа продолжилась.</summary>
        {recoveredFailures.map(m => <p key={m.id}>{describeMessageError(m.error)}</p>)}
      </details>}
      {steps.map(m => {
        const isFinal = hasFinal && m.id === last.id;
        // An aborted/failed step is historical once a later assistant step
        // exists: the run continued, so its old banner must not read as current.
        const historicalError = groupedIds.has(m.id) || recoveredIds.has(m.id) || isAbortedError(m.error) && m.id !== last.id;
        // Message failures and output limits must remain visible even if the user folded progress.
        const problem = m.error ? !historicalError : !!m.finish && !['stop','end_turn','stop_sequence','tool-calls','tool_calls'].includes(m.finish);
        // A step where the assistant actually wrote an answer is content, not work
        // trace: folding it away hides substantive replies merely because the model
        // called one more tool afterwards.
        const wroteAnswer = !m.summary && written.has(m.id) && (m.id === newestNote || !!m.error || !active);
        const visible = isFinal || expanded || problem || wroteAnswer;
        if (visible) visited.current.add(m.id);
        return <div key={m.id} id={`${regionId}-${m.id}`} data-message-id={m.id} className={isFinal ? `turn-answer${progress.length ? ' after-progress' : ''}` : 'turn-step'}
          hidden={!visible}>
          {(visible || visited.current.has(m.id)) && <AssistantMessageView sessionId={sessionId} message={m} active={active && !terminal} foldTrace={!expanded && !isFinal} historicalError={historicalError} />}
        </div>;
      })}
      {repeatedConnectionFailures.length > 0 && <div className="msg-error" role="alert">
        <div>{describeMessageError(last.error)} Попыток: {repeatedConnectionFailures.length}.</div>
        {!active && <div>Проверьте результат последнего действия. Чтобы продолжить, можно выбрать другую модель внизу чата и указать, с какого шага продолжать.</div>}
        <details className="model-attempt-details"><summary>Ошибки по попыткам</summary>
          <ol>{repeatedConnectionFailures.map(m => <li key={m.id}>{describeMessageError(m.error)}</li>)}</ol>
        </details>
        {last.providerID && last.modelID && <ModelConnectionCheck providerID={last.providerID} modelID={last.modelID} agent={store.isPiSession(sessionId) ? 'pi' : 'opencode'} />}
      </div>}
    </div>
    {awaitingJob && <div className="turn-image-jobs"><ImageCardPlaceholder label="Отправляю задание…" /></div>}
    {generated.length>0 && <div className="turn-generated-results"><Suspense fallback={<ImageCardPlaceholder label="Загрузка результата…" />}>{(paired ? generated.slice(0,1) : generated).map((result,i)=><GeneratedImages key={result.images[0]?.url??i} result={result} revision={paired ? generated[1] : undefined}/>)}</Suspense></div>}
    {imageJobs.length>0 && <Suspense fallback={generated.length ? null : <ImageCardPlaceholder label="Загрузка статуса…" />}><ImageJobs jobs={imageJobs} imageUrls={imageUrls}/></Suspense>}
    {terminal && !last.summary && <ResultLinks session={sessionId} parts={allParts} answer={answerText(parts)} images={turnImageResults(allParts.filter(p=>p.sessionID===sessionId && p.state?.status==='completed')).flatMap(r=>r.images.map(i=>i.url))}/>}
    {terminal && <div className="message-footer turn-footer">
      {!!answerText(parts).trim() && <CopyButton text={answerText(parts)} label={last.summary ? "Копировать сводку" : hasFinal ? "Копировать весь ответ" : "Копировать незавершённый ответ"} compact />}
      {!!answerText(parts).trim() && <Speaker id={`chat:${sessionId}:${last.id}`} text={answerText(parts)}/>}
      <MessageTimestamp value={last.time.completed!} />
      <details className="turn-details"><summary>Сведения</summary><div>
        {metrics.profiles.length > 0 && <span>{metrics.profiles.join(' → ')}</span>}
        <span>{stepCountLabel(messages.length)}{partial ? ' в загруженной истории' : ''}</span>
        {metrics.output > 0 && <span>{metrics.output.toLocaleString('ru-RU')} выходных токенов{metrics.partial ? ' (данные неполные)' : ''}</span>}
      </div></details>
    </div>}
  </section>;
}, (a, b) => a.sessionId === b.sessionId && a.active === b.active && a.partial === b.partial
  && a.progressState === b.progressState && a.progressKey === b.progressKey
  && a.messages.length === b.messages.length && a.messages.every((m, i) => m === b.messages[i]));

function MessageAttachmentViewer({sessionId, initialKey, onClose}: {sessionId:string; initialKey:string; onClose:()=>void}) {
  const s = useAppState();
  // Only user attachments; the same list object while nothing it shows changed.
  const next = sessionSources(s.chat.sessions[sessionId]), stable = useRef(next);
  const same = stable.current.length === next.length && next.every((f, i) => { const o = stable.current[i]; return o.key === f.key && o.url === f.url && o.name === f.name && o.mime === f.mime; });
  if (!same) stable.current = next;
  return <AttachmentViewer files={stable.current} initialKey={initialKey} onClose={onClose}/>;
}

export const UserMessageView = memo(function UserMessageView({ message }: { message: UserMessage }) {
  const [viewedFile,setViewedFile] = useState<string|null>(null);
  const select = useMemo(() => {
    const parts = selectedMessageParts(message.sessionID, [message.id]);
    return (s: AppState) => ({ parts: parts(s) });
  }, [message.id, message.sessionID]);
  const { parts: allParts } = useAppSelector(select);
  const parts = allParts.filter(
    (p) => p.type === "text" && !p.synthetic && !p.ignored,
  );
  const files = attachmentParts(allParts);
  const imageReferences = allParts.flatMap(p => {
    const ref = imageReference(p.metadata?.enkiImageReference);
    return ref ? [{ ...ref, id: p.id }] : [];
  });
  const text = parts
    .map((p) => p.text ?? "")
    .join("\n")
    .trim();
  if (!text && !files.length && !imageReferences.length) return null;
  const steering = parts.some(p => p.metadata?.arvelaSteering === 1);
  return <div className={`user-message ${steering ? "user-message-steering" : ""}`} data-scroll-anchor={`message:${message.id}`}>
    {steering && <span className="steering-label">↳ Уточнение</span>}
    {text && <div className="msg-user">{text}</div>}
    {imageReferences.map(ref => <div className="msg-meta" key={ref.id}>{ref.name} · {ref.available
      ? 'Сохранено для редактора. В этом запросе Enki не передала изображение модели: в профиле не включён Vision.'
      : 'Изображение недоступно выбранной модели и редактору.'}</div>)}
    {files.length > 0 && <div className="message-file-list">{files.map(file => <button className="message-file" key={file.id} onClick={()=>setViewedFile(file.id)}><AttachmentThumbnail file={{key:file.id,name:file.filename||"Вложение",mime:file.mime,url:file.url}}/>{file.filename || "Вложение"}</button>)}</div>}
    {viewedFile && <MessageAttachmentViewer sessionId={message.sessionID} initialKey={viewedFile} onClose={()=>setViewedFile(null)}/>}
    <div className="message-footer"><MessageTimestamp value={message.time.created}/><CopyButton text={text} label="Копировать сообщение" compact/><MessageEdit message={message} text={text}/></div>
  </div>;
});

export function PermissionCard({
  req,
  onReply,
}: {
  req: PermissionRequest;
  onReply: (r: "once" | "always" | "reject") => void | boolean | Promise<void | boolean>;
}) {
  const [sending, setSending] = useState(false), [error, setError] = useState(""), flight = useRef(false), alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const bashScope = req.permission === "bash" && req.metadata?.alwaysScope === "tool" && req.metadata?.alwaysTool === "bash";
  const answer = async (reply: "once" | "always" | "reject") => {
    if (flight.current) return;
    flight.current = true; setSending(true); setError("");
    try { if (await onReply(reply) === false && alive.current) setError("Ответ не отправлен. Запрос сохранён; проверьте подключение."); }
    catch { if (alive.current) setError("Ответ не отправлен. Запрос сохранён; проверьте подключение."); }
    finally { flight.current = false; if (alive.current) setSending(false); }
  };
  return (
    <div
      className="action-card"
      role="alertdialog"
      aria-busy={sending}
      aria-label="Запрос разрешения"
      onKeyDown={event => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        void answer("reject");
      }}
    >
      <div className="caption">Нужно разрешение</div>
      <div className="body">
        Агент просит разрешение <b>{req.permission}</b>
        {req.tool?.callID ? " для вызова инструмента" : ""}.
      </div>
      {typeof req.metadata?.title === "string" && <p>{req.metadata.title}</p>}
      {req.patterns && req.patterns.length > 0 && (
        <div className="patterns">{req.patterns.join("\n")}</div>
      )}
      {req.metadata && Object.keys(req.metadata).length > 0 && (
        <details className="permission-details"><summary>Сведения о запросе</summary><div className="patterns">
          {truncate(JSON.stringify(req.metadata, null, 2), 1500)}
        </div></details>
      )}
      {error && <div className="composer-error" role="alert">{error}</div>}
      {bashScope && <p className="muted small">Можно разрешить все Bash-команды только в этом чате. Другие инструменты сохранят свои разрешения.</p>}
      <div className="btn-row">
        <button className="btn small danger" disabled={sending} onClick={() => void answer("reject")}>
          Отклонить
        </button>
        <button
          className="btn small"
          disabled={sending}
          onClick={() => void answer("always")}
          title={bashScope ? "Разрешать все Bash-команды в этом чате, включая после перезапуска Enki" : "Запомнить разрешение только для этого действия в этом чате"}
        >
          {bashScope ? "Разрешать Bash в этом чате" : "Запомнить это действие"}
        </button>
        <button className="btn small primary" disabled={sending} onClick={() => void answer("once")}>
          Разрешить один раз
        </button>
      </div>
    </div>
  );
}

export {QuestionCard} from "./QuestionCard";
