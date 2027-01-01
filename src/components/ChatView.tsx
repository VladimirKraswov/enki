import { SessionFinder } from './SessionFinder';
import { conversationWindow } from '../chat/window';
import { WorkspacePicker } from './WorkspacePicker';
import { SpeechActions } from './Speech';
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
import { workView } from '../chat/workView';
import { ExecutionCard, executionPhase } from './ExecutionCard';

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
  let activeTool: string | undefined, activeStart: number | undefined, outputSecond: number | undefined;
  if (last?.role === "assistant" && (!last.time.completed || last.finish === "tool-calls" || last.finish === "tool_calls")) {
    for (const id of slot?.partsByMessage[last.id] ?? []) {
      const part = slot!.parts[id];
      if (part?.type === "tool" && part.state?.status === "running") { activeTool = part.tool ?? "инструмент";
        activeStart = part.state.time?.start;
        outputSecond = Math.floor((part.state.time?.output ?? 0) / 1000);
        break; }
    }
  }
  const pending = sessionId ? store.pendingInteraction(sessionId) : null;
  const reveal = s.ui.revealMessage;
  const originRecord = sessionId && s.prefs.handoffOrigins?.[sessionId];
  const legacySource = sessionId && s.prefs.piSessions?.[sessionId]?.handoffFrom;
  return {
    sessionId, directory, slot, order, count: order.length, metadata: slot?.messageRevision,
    status: slot?.status, lastError: slot?.lastError, activeTool, activeStart, outputSecond,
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
  const [away, setAway] = useState(false), [finder,setFinder]=useState(false);
  const [dismissedError,setDismissedError]=useState<string|null>(null);
  const findButton=useRef<HTMLButtonElement>(null), paging=useRef(false);
  const nearEdge=useRef<((dir:'up'|'down')=>void)|null>(null);
  const following = useRef(positions.get(cacheKey)?.position.following ?? true);
  const tail = useRef(true), jump = useRef(false);
  const first = useRef<string | undefined>(following.current ? undefined : positions.get(cacheKey)?.first);
  const [, redraw] = useState(0);
  if (reveal && order.includes(reveal.messageID)) {
    following.current = false;
    const index = order.indexOf(reveal.messageID);
    first.current = order[Math.max(0,Math.min(order.length-120,index-60))];
  }
  const range = conversationWindow(order, first.current, following.current);
  const headers = slot?.messages;
  const end=range.end, last=headers?.[order[end-1]];
  // A whole page of tool calls can render as a single collapsed row. Fill
  // from the preceding page without ever exceeding the reader's 120 entries.
  const foldedTail=following.current && range.start>0 && last?.role==='assistant' && !last.summary &&
    order.slice(range.start,end).every(id=>{
      const step=headers?.[id];
      return step?.role==='assistant'&&!step.summary&&step.parentID===last.parentID;
    });
  const start=foldedTail?Math.max(0,range.start-60):range.start;
  first.current = order[start]; tail.current = end === order.length;
  // Streamed parts have their own subscriptions in the message views. They
  // don't change headers or grouping, unless the reducer bumps messageRevision.
  const messages = useMemo(() => order.slice(start, end).flatMap(id => headers?.[id] ? [headers[id]] : []), [headers, order, start, end, metadata]);
  // A live busy/retry status is newer than any terminal banner from an earlier
  // step. Showing both "Ответ остановлен" and "Выполняется команда" is a
  // contradiction; the active status wins until it settles or a new error arrives.
  const ongoing = status?.type === 'busy' || status?.type === 'retry' || status?.type === 'waiting';
  const bannerError = useMemo(() => ongoing ? null : sessionBannerError(lastError,
    order.slice(-60).flatMap(id => headers?.[id] ? [headers[id]] : [])), [ongoing, lastError, headers, order, metadata]);
  const bannerKey=JSON.stringify([cacheKey,slot?.lastOutcome?.commandID,order[order.length-1],bannerError]);
  const visibleBanner=bannerError && bannerKey!==dismissedError ? bannerError : null;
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
      const dir=event.deltaY<0?'up':'down';view.intent(dir);nearEdge.current?.(dir);
    };
    const key = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).closest('textarea,input,[contenteditable="true"]')) return;
      if (['ArrowUp','PageUp','Home'].includes(e.key) || (e.key === ' ' && e.shiftKey)) {view.intent('up');nearEdge.current?.('up');}
      if (['ArrowDown','PageDown','End'].includes(e.key) || (e.key === ' ' && !e.shiftKey)) {view.intent('down');nearEdge.current?.('down');}
    };
    let touchY = 0;
    const touchStart = (e: TouchEvent) => { touchY = e.touches[0]?.clientY ?? 0; };
    const touchMove = (e: TouchEvent) => {
      const y = e.touches[0]?.clientY ?? touchY;
      if (y !== touchY) {const dir=y>touchY?'up':'down';view.intent(dir);nearEdge.current?.(dir);}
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
  const [manualPage,setManualPage]=useState(false);
  const inputs: unknown[] = [start, end, permission, question, visibleBanner, more, historyLoading, historyError,manualPage];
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
      const exact=()=>Array.from(row.querySelectorAll<HTMLElement>('[data-scroll-anchor]')).find(el=>el.dataset.scrollAnchor===`message:${reveal.messageID}`);
      const land=()=>{const scroll=scrollRef.current;if(!scroll)return;const target=exact()??row;scroll.scrollTop+=target.getBoundingClientRect().top-scroll.getBoundingClientRect().top-24;controller.current?.onScroll();target.tabIndex=-1;target.focus({preventScroll:true});store.setUi({revealMessage:null});};
      const toggle=row.querySelector<HTMLButtonElement>('.turn-progress-toggle[aria-expanded="false"]');
      if(toggle&&(!exact()||exact()?.closest('[hidden]'))){toggle.click();const frame=requestAnimationFrame(land);return()=>cancelAnimationFrame(frame);}land();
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
      if (!controller.current || first.current!==previous || following.current) return;
      const next = store.state.chat.sessions[sessionId]?.messageOrder ?? [];
      const index = next.indexOf(previous ?? '');
      if (index > 0) first.current = next[Math.max(0, index - 60)];
      redraw(n => n + 1);
    }
  };
  const newer = () => {
    following.current = false; controller.current?.pause();
    first.current = order[Math.min(Math.max(0,order.length-120),start + 40)]; redraw(n => n + 1);
  };
  const canPage=(start>0||more)&&!historyError&&!historyLoading&&!reveal;
  const loadPrevious=()=>{
    if(paging.current||!canPage)return;
    setManualPage(false);paging.current=true;
    void older().finally(()=>{requestAnimationFrame(()=>{paging.current=false;});});
  };
  nearEdge.current=dir=>{const el=scrollRef.current;if(!el||paging.current||historyLoading||reveal)return;
    const travel=Math.max(0,el.scrollHeight-el.clientHeight);
    const margin=Math.min(420,Math.max(100,el.clientHeight*.65),travel/2);
    if(dir==='up'&&el.scrollTop<=margin&&canPage){
      // Never let a small wheel gesture evict visible steps. In a short
      // folded window both edges coincide; paging would jump a full turn.
      if(el.clientHeight>0&&end-start>60){
        const cut=order[start+60];
        const row=Array.from(el.querySelectorAll<HTMLElement>('[data-message-ids]')).find(n=>n.dataset.messageIds?.split(' ').includes(cut));
        const step=Array.from(row?.querySelectorAll<HTMLElement>('[data-message-id]')??[]).find(n=>n.dataset.messageId===cut&&n.offsetHeight>0);
        if(!travel||!row||(step??row).getBoundingClientRect().top<el.getBoundingClientRect().bottom){setManualPage(true);return;}
      }
      loadPrevious();
    }
    if(dir==='down'&&travel-Math.max(0,el.scrollTop)<=margin&&end<order.length){setManualPage(false);paging.current=true;newer();requestAnimationFrame(()=>{paging.current=false;});}
  };
  const latest = () => {
    setManualPage(false);following.current = true; first.current = order[Math.max(0,order.length - 60)];
    jump.current = true; redraw(n => n + 1);
  };
  // The runtime's event stream is the only source of live status: while it is
  // down, running/idle is not confirmed (a read-only archive has no live state).
  // A short reconnect is not an outage: only a stalled stream reports itself.
  const stalled = useStreamStalled(streamState, streamDownSince);
  const broken = live && stalled;
  const unconfirmed = broken || (live && !!statusError);
  const outcome = live ? slot?.lastOutcome : null;
  const phase = executionPhase({ status, activeTool, permission: !!permission, question: !!question, unconfirmed, outcome: outcome?.state });
  // Provenance must be visible: a handed-over chat never pretends the earlier
  // turns were its own.
  const origin = store.handoffOrigin(sessionId);
  return <div className="chat-viewport">
    <SpeechActions content={contentRef}/>
    {sessionId&&<button ref={findButton} className="finder-open btn ghost" aria-label="Поиск по чату" title="Поиск по чату" aria-expanded={finder} onClick={()=>setFinder(v=>!v)}><Icon name="search" size={16}/></button>}
    {finder&&sessionId&&<SessionFinder sid={sessionId} slot={slot} more={more} loading={historyLoading} error={historyError} onClose={()=>{setFinder(false);findButton.current?.focus();}} onJump={id=>{setFinder(false);store.setUi({revealMessage:{sessionID:sessionId,messageID:id,directory,server:store.state.prefs.workspaceKey??store.state.prefs.endpoint}});}}/>}
    <div className="chat-scroll" ref={scrollRef} onScroll={() => {const direction=controller.current?.onScroll();if(direction&&!following.current)nearEdge.current?.(direction);}} tabIndex={0} aria-label="История чата">
      <div className="chat-inner" ref={contentRef} data-history-tail={sessionId&&end===order.length&&(start>0||more)?'true':undefined}>
        {manualPage&&canPage&&<button type="button" className="btn small history-previous-steps" onClick={loadPrevious}>Показать предыдущие шаги</button>}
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
        {sessionId && slot && historyLoading && start===0 && <small role="status">Загрузка истории…</small>}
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
              active={end === order.length && index === visibleRows.length - 1 && !!slot && ongoing} />}
          </div>;
        })}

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
        {visibleBanner && <div className="msg-error" role="alert">{visibleBanner} <button type="button" className="btn" onClick={()=>setDismissedError(bannerKey)}>Понятно</button></div>}
        {phase && <ExecutionCard phase={phase} verification={outcome?.verification} work={slot && !unconfirmed ? workView(slot) : undefined} detail={unconfirmed && statusError ? `Не удалось проверить состояние чата: ${statusError}` : undefined}>
          {phase.kind === 'settled' && outcome?.checks && <ol aria-label="Подтверждения Runtime">{outcome.checks.map((check,i)=><li key={i}>{check}</li>)}</ol>}
          {phase.kind === 'settled' && outcome?.commandID && <p>Квитанция: <code>{outcome.commandID}</code></p>}
          {unconfirmed && <>
            <button className="btn" onClick={() => void (statusError ? store.retryProjectAccess() : store.retryConnection())}>{statusError ? "Проверить доступ к проекту" : "Проверить соединение"}</button>
            {statusError && platform() === "macos" && <a className="btn" href="https://support.apple.com/guide/mac-help/control-access-to-files-and-folders-on-mac-mchld5a35146/mac" target="_blank" rel="noreferrer">Восстановление доступа</a>}
          </>}
        </ExecutionCard>}
        {permission && <PermissionCard key={permission.id} req={permission} onReply={r => store.replyPermission(permission, r)} />}
        {question && <QuestionCard key={question.id} req={question} onReply={(a, files) => store.replyQuestion(question, a, files)} onReject={() => void store.rejectQuestion(question)} />}
      </div>
    </div>
    {away && sessionId && <button className="jump-latest" title="Перейти к последнему сообщению" aria-label="К последнему сообщению" onClick={latest}><Icon name="arrowDown" size={18} /><span>Вниз</span></button>}
  </div>;
}
