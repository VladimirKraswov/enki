import { conversationWindow } from '../chat/window';
import { WorkspacePicker } from './WorkspacePicker';
import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { store, useAppSelector } from '../state/store';
import type { AppState } from '../state/types';
import { AssistantTurnView, PermissionCard, QuestionCard, UserMessageView } from './render';
import { ChatScrollController, type ReadingPosition } from '../chat/scroll';
import { useStreamStalled } from './useStreamStalled';
import { groupConversation } from '../chat/turns';
import { dayKey, dayLabel } from '../chat/time';
import { Icon } from './Icon';
import { platform } from '../native/platform';
import { sessionBannerError } from '../chat/errors';
import { InferenceStatus } from './InferenceStatus';

const positions = new Map<string, { position: ReadingPosition; first?: string; progress?: Record<string, boolean> }>();
const emptyOrder: readonly string[] = [];
const selectScope = (s: AppState) => ({
  workspace: s.prefs.workspaceKey ?? s.prefs.endpoint, directory: s.directory, sessionId: s.activeSessionId,
});
const selectConversation = (s: AppState) => {
  const { workspace, directory, sessionId } = selectScope(s);
  const slot = sessionId ? s.chat.sessions[sessionId] : undefined;
  const order = slot?.messageOrder ?? emptyOrder;
  const last = slot?.messages[order[order.length - 1] ?? ""];
  let activeTool: string | undefined;
  if (last?.role === "assistant" && (!last.time.completed || last.finish === "tool-calls" || last.finish === "tool_calls")) {
    for (const id of slot?.partsByMessage[last.id] ?? []) {
      const part = slot!.parts[id];
      if (part?.type === "tool" && part.state?.status === "running") { activeTool = part.tool ?? "инструмент"; break; }
    }
  }
  const pending = sessionId ? store.pendingInteraction(sessionId) : null;
  const reveal = s.ui.revealMessage;
  const originRecord = sessionId && s.prefs.handoffOrigins?.[sessionId];
  const legacySource = sessionId && s.prefs.piSessions?.[sessionId]?.handoffFrom;
  return {
    sessionId, directory, slot, order, count: order.length, metadata: slot?.messageRevision,
    status: slot?.status, lastError: slot?.lastError, activeTool,
    permission: pending?.permissions[0], question: pending?.questions[0],
    reveal: reveal && reveal.sessionID === sessionId && reveal.directory === directory && reveal.server === workspace ? reveal : null,
    more: !!sessionId && !!s.historyCursors[sessionId] && !s.olderExhausted[sessionId],
    historyLoading: s.ui.historyLoading, historyError: s.ui.historyError,
    streamState: s.connection.streamState, streamDownSince: s.connection.streamDownSince, statusError: s.connection.statusError,
    live: !!sessionId && !store.isLegacySession(sessionId),
    sources: originRecord || legacySource ? s.sessions : undefined,
    archivedSources: originRecord || legacySource ? s.archivedSessions : undefined,
    originRecord, legacySource,
    notSent: sessionId ? store.notSent.get(sessionId) : undefined,
  };
};

export function ChatView() {
  const { workspace, directory, sessionId } = useAppSelector(selectScope);
  const key = JSON.stringify([workspace, directory, sessionId]);
  return <Conversation key={key} cacheKey={key} />;
}
function Conversation({ cacheKey }: { cacheKey: string }) {
  const { sessionId, directory, slot, order, metadata, status, lastError, activeTool, permission, question, reveal, more,
    historyLoading, historyError, streamState, streamDownSince, statusError, live, notSent } = useAppSelector(selectConversation);
  const scrollRef = useRef<HTMLDivElement>(null), contentRef = useRef<HTMLDivElement>(null);
  const progressState = useRef<Record<string, boolean>>(positions.get(cacheKey)?.progress ?? {});
  const controller = useRef<ChatScrollController | null>(null);
  const [away, setAway] = useState(false);
  const following = useRef(positions.get(cacheKey)?.position.following ?? true);
  const tail = useRef(true), jump = useRef(false);
  const first = useRef<string | undefined>(following.current ? undefined : positions.get(cacheKey)?.first);
  const [, redraw] = useState(0);
  if (reveal && order.includes(reveal.messageID)) {
    following.current = false;
    const range = conversationWindow(order, first.current, false), index = order.indexOf(reveal.messageID);
    if (index < range.start || index >= range.end) first.current = reveal.messageID;
  }
  const {start, end} = conversationWindow(order, first.current, following.current);
  first.current = order[start]; tail.current = end === order.length;
  const messages = useMemo(() => order.slice(start, end).map(id => slot!.messages[id]).filter(Boolean), [slot, order, start, end, metadata]);
  // A live busy/retry status is newer than any terminal banner from an earlier
  // step. Showing both "Ответ остановлен" and "Выполняется команда" is a
  // contradiction; the active status wins until it settles or a new error arrives.
  const bannerError = status?.type === "busy" || status?.type === "retry"
    ? null
    : sessionBannerError(lastError, order.slice(-60).map(id => slot!.messages[id]).filter(Boolean));
  const visibleRows = useMemo(() => groupConversation(messages), [messages]);

  useLayoutEffect(() => {
    const el = scrollRef.current!, content = contentRef.current!;
    const view = new ChatScrollController(el, (follow, offBottom) => {
      following.current = follow && tail.current;
      setAway(offBottom || !tail.current);
      store.setConversationAtBottom(follow && !offBottom && tail.current);
    }, positions.get(cacheKey)?.position);
    controller.current = view;
    const resize = new ResizeObserver(() => view.schedule());
    resize.observe(el); resize.observe(content);
    const wheel = (event: WheelEvent) => {
      if (Math.abs(event.deltaY) <= Math.abs(event.deltaX) || !event.deltaY) return;
      // Scrolling inside an expanded tool card should not move the conversation.
      let node = event.target as HTMLElement | null;
      while (node && node !== el) {
        if (node.scrollHeight > node.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(node).overflowY)
          && (event.deltaY < 0 ? node.scrollTop > 0 : node.scrollTop + node.clientHeight < node.scrollHeight - 1)) return;
        node = node.parentElement;
      }
      view.intent(event.deltaY < 0 ? 'up' : 'down');
    };
    const key = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).closest('textarea,input,[contenteditable="true"]')) return;
      if (['ArrowUp','PageUp','Home'].includes(e.key) || (e.key === ' ' && e.shiftKey)) view.intent('up');
      if (['ArrowDown','PageDown','End'].includes(e.key) || (e.key === ' ' && !e.shiftKey)) view.intent('down');
    };
    let touchY = 0;
    const touchStart = (e: TouchEvent) => { touchY = e.touches[0]?.clientY ?? 0; };
    const touchMove = (e: TouchEvent) => {
      const y = e.touches[0]?.clientY ?? touchY;
      if (y !== touchY) view.intent(y > touchY ? 'up' : 'down');
      touchY = y;
    };
    const disclosure = () => view.pause();
    el.addEventListener('conversation-disclosure', disclosure);
    const pointer = (e: PointerEvent) => {
      if (e.target === el && e.clientX >= el.getBoundingClientRect().left + el.clientWidth - 14) {
        view.pause(); view.intent('down');
      }
    };
    el.addEventListener('wheel', wheel, { passive: true }); el.addEventListener('keydown', key);
    el.addEventListener('touchstart', touchStart, { passive: true }); el.addEventListener('touchmove', touchMove, { passive: true });
    el.addEventListener('pointerdown', pointer);
    return () => {
      positions.set(cacheKey, { position: {...view.snapshot(), following:following.current}, first: first.current, progress: progressState.current });
      if (positions.size > 80) positions.delete(positions.keys().next().value!);
      resize.disconnect(); view.dispose(); controller.current = null;
      el.removeEventListener('conversation-disclosure', disclosure);
      el.removeEventListener('wheel', wheel); el.removeEventListener('keydown', key);
      el.removeEventListener('touchstart', touchStart); el.removeEventListener('touchmove', touchMove); el.removeEventListener('pointerdown', pointer);
    };
  }, [cacheKey]);
  // Before paint, preserve anchors for React updates; ResizeObserver handles async height changes.
  // The layout watches structural changes here and asynchronous text growth
  // through ResizeObserver, independently of the rows' token subscriptions.
  const layoutInputs = useRef<readonly unknown[]>([]);
  const inputs: unknown[] = [start, end, permission, question, bannerError, more, historyLoading, historyError];
  for (const message of messages) {
    inputs.push(message);
    for (const id of slot?.partsByMessage[message.id] ?? []) inputs.push(slot!.parts[id]);
  }
  useLayoutEffect(() => {
    const previous = layoutInputs.current;
    const changed = previous.length !== inputs.length || inputs.some((value, index) => value !== previous[index]);
    layoutInputs.current = inputs;
    if (jump.current) { jump.current = false; controller.current?.latest(); }
    else if (changed) controller.current?.layout();
  });

  useLayoutEffect(() => {
    if (!reveal || !scrollRef.current) return;
    const row = Array.from(scrollRef.current.querySelectorAll<HTMLElement>("[data-message-ids]")).find(el => el.dataset.messageIds?.split(" ").includes(reveal.messageID));
    if (row) {
      controller.current?.pause(); controller.current?.intent("up");
      const scroll = scrollRef.current; scroll.scrollTop += row.getBoundingClientRect().top - scroll.getBoundingClientRect().top - 24;
      controller.current?.onScroll();
      // Keyboard and screen-reader users land on the revealed message, not back on the toolbar.
      row.tabIndex = -1; row.focus({ preventScroll: true });
      store.setUi({ revealMessage: null });
    } else if (slot && !historyLoading && !order.includes(reveal.messageID)) {
      // The message left the loaded history (reload, deletion): drop the stale request
      // instead of jumping unexpectedly when it reappears later.
      store.setUi({ revealMessage: null });
    }
  }, [reveal]);

  const older = async () => {
    following.current = false;
    controller.current?.pause();
    if (start) { first.current = order[Math.max(0, start - 60)]; redraw(n => n + 1); }
    else if (sessionId) {
      const previous = first.current;
      await store.loadOlderMessages(sessionId);
      if (!controller.current) return;
      const next = store.state.chat.sessions[sessionId]?.messageOrder ?? [];
      const index = next.indexOf(previous ?? '');
      if (index > 0) first.current = next[Math.max(0, index - 60)];
      redraw(n => n + 1);
    }
  };
  const newer = () => {
    following.current = false; controller.current?.pause();
    first.current = order[Math.min(order.length - 1,start + 60)]; redraw(n => n + 1);
  };
  const latest = () => {
    following.current = true; first.current = order[Math.max(0,order.length - 60)];
    jump.current = true; redraw(n => n + 1);
  };
  // The runtime's event stream is the only source of live status: while it is
  // down, running/idle is not confirmed (a read-only archive has no live state).
  // A short reconnect is not an outage: only a stalled stream reports itself.
  const stalled = useStreamStalled(streamState, streamDownSince);
  const broken = live && stalled;
  const unconfirmed = broken || (live && !!statusError);
  // Provenance must be visible: a handed-over chat never pretends the earlier
  // turns were its own.
  const origin = store.handoffOrigin(sessionId);
  return <div className="chat-viewport">
    <div className="chat-scroll" ref={scrollRef} onScroll={() => controller.current?.onScroll()} tabIndex={0} aria-label="История чата">
      <div className="chat-inner" ref={contentRef}>
        {!sessionId && !historyLoading && <div className="welcome">
          <div className="welcome-mark"><span>⌁</span></div><h1>С чего начнём?</h1><WorkspacePicker />
          <p className="welcome-context">{store.isProjectless() ? 'Задайте вопрос или поручите любую задачу' : 'Работа с файлами выбранного проекта'}</p>
        </div>}
        {origin && <div className="handoff-provenance" role="note">
          <Icon name="handoff" size={15} />
          <details><summary>Контекст из чата «{origin.title}»{origin.omitted > 0 ? " · часть контекста недоступна" : ""}</summary><p>Источник: {origin.engine === 'pi' ? 'Enki / Pi' : 'OpenCode'}. Агент использует контекст этой переписки. Полная история доступна в исходном чате.
            {origin.omitted > 0 && ` Ранние ${origin.omitted} реплик(и) не поместились и были опущены.`}{' '}
            {origin.session && <button className="btn small ghost" onClick={() => void store.openChat(origin.session!)}>Открыть исходный чат</button>}
          </p></details>
        </div>}
        {sessionId && historyLoading && !slot && <div className="empty-hint">Загрузка истории…</div>}
        {sessionId && historyError && <div className="msg-error" role="alert">{historyError}{' '}
          <button className="btn small ghost" onClick={() => void store.loadHistory(sessionId, directory!)}>Повторить</button></div>}
        {(start > 0 || more) && <button className="history-more" disabled={historyLoading} onClick={() => void older()}>
          {historyLoading ? 'Загрузка…' : start ? `${start} предыдущих сообщений` : 'Загрузить более ранние сообщения'}<Icon name="chevron" size={16} />
        </button>}
        {visibleRows.map((row, index) => {
          const shown = row.kind === 'assistant' ? row.messages : [];
          const firstMessage = row.kind === 'user' ? row.message : shown[0];
          const previous = visibleRows[index - 1];
          const previousTime = previous ? previous.kind === 'user' ? previous.message.time.created : previous.messages[previous.messages.length - 1].time.created : 0;
          return <div className="history-message" key={row.key} data-message-ids={row.kind === "user" ? row.message.id : shown.map(m => m.id).join(" ")}>
            {dayKey(firstMessage.time.created) && (index === 0 || dayKey(previousTime) !== dayKey(firstMessage.time.created)) &&
              <div className="history-date">{dayLabel(firstMessage.time.created)}</div>}
            {row.kind === 'user' ? <UserMessageView message={row.message} /> : <AssistantTurnView sessionId={sessionId!} messages={shown} progressState={progressState.current} progressKey={row.key}
              partial={(index === 0 && (more || start > 0)) || (index === visibleRows.length - 1 && end < order.length)}
              active={end === order.length && index === visibleRows.length - 1 && !!slot && ['busy', 'retry'].includes(slot.status.type)} />}
          </div>;
        })}
        {end < order.length && <button className="history-more" onClick={newer}>Следующие сообщения · {order.length - end}<Icon name="chevron" size={16}/></button>}
        {sessionId && (notSent ?? []).map(n => (
          <div className="history-message" key={`not-sent-${n.id}`}>
            <div className="msg-user"><div className="msg-body"><div className="msg-text">{n.text.length > 4000 ? `${n.text.slice(0, 4000)}…` : n.text}</div></div></div>
            <div className="status-line" role="alert">
              {n.state === 'refused' ? `Запрос не отправлен: ${n.reason}` : `Запрос остановлен: ${n.reason}`}
              {' '}<button className="btn small" onClick={() => void store.returnNotSent(sessionId, n.record)}>Вернуть в черновик</button>{' '}
              <button className="btn small ghost" onClick={() => store.dismissNotSent(sessionId, n.id)}>Скрыть</button>
            </div>
          </div>
        ))}
        {bannerError && <div className="msg-error" role="alert">{bannerError}</div>}
        {/* Without a live stream the alert below replaces the spinner: running is unconfirmed. */}
        {!unconfirmed && (question || permission) && <div className="status-line waiting-for-user" role="status">{permission ? 'Ожидает вашего разрешения' : 'Ожидает вашего ответа'}</div>}
        {!unconfirmed && !question && !permission && slot?.status.type === 'busy' && !activeTool && slot.status.inference && <InferenceStatus progress={slot.status.inference} />}
        {!unconfirmed && !question && !permission && slot?.status.type === 'busy' && (activeTool || !slot.status.inference) && <div className="status-line" role="status"><span className="tool-spinner" aria-hidden />{activeTool === 'bash'
          ? 'Выполняется команда. Агент ждёт её результат.' : activeTool ? `Выполняется инструмент: ${activeTool}` : 'Агент работает…'}</div>}
        {!unconfirmed && !question && !permission && slot?.status.type === 'retry' && <div className="status-line" role="status"><span className="tool-spinner" aria-hidden />{slot.status.message ?? 'Повтор подключения…'}</div>}
        {!unconfirmed && !question && !permission && slot?.status.type === 'waiting' && <div className="status-line" role="status">{slot.status.message ?? 'Ожидание следующего шага'}</div>}
        {permission && <PermissionCard key={permission.id} req={permission} onReply={r => store.replyPermission(permission, r)} />}
        {question && <QuestionCard key={question.id} req={question} onReply={(a, files) => store.replyQuestion(question, a, files)} onReject={() => void store.rejectQuestion(question)} />}
        {unconfirmed && <div className="status-line" role="alert">
          {statusError ? `Не удалось проверить состояние чата: ${statusError}` : "Нет свежих событий. Выполнение не подтверждено; история сохранена."}
          <button className="btn" onClick={() => void (statusError ? store.retryProjectAccess() : store.retryConnection())}>{statusError ? "Проверить доступ к проекту" : "Проверить соединение"}</button>
          {statusError && platform() === "macos" && <a className="btn" href="https://support.apple.com/guide/mac-help/control-access-to-files-and-folders-on-mac-mchld5a35146/mac" target="_blank" rel="noreferrer">Восстановление доступа</a>}
        </div>}
      </div>
    </div>
    {away && sessionId && <button className="jump-latest" title="Перейти к последнему сообщению" aria-label="К последнему сообщению" onClick={latest}><Icon name="arrowDown" size={18} /><span>Вниз</span></button>}
  </div>;
}
