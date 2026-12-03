import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { activePluginUi } from "../agent/runtime/pluginUi/active";
import { isMcpStartupNotice, McpRecoveryBudget } from "../capabilities/recovery";
import { errText, store, useAppSelector } from "../state/store";
import type { AppState } from "../state/types";

const budget = new McpRecoveryBudget();
const noop = () => () => {};
const notReady = () => false;
const EMPTY_NOTICES: readonly { text: string }[] = [];
const noNotices = () => EMPTY_NOTICES;
const SERVICE_NAMES: Record<string, string> = { "enki-images": "Генератор изображений", "web-search": "Поиск в интернете",
  "web-compass": "Web Compass", "cua-desktop": "Управление компьютером", "enki-schedules": "Таймеры", "rea-remote": "Удалённое выполнение (REA)" };

/** Discovery recovery only. Never interrupts a turn or repeats a tool action. */
export function McpRecoveryNotice({ sessionId, directory }: { sessionId: string; directory: string }) {
  const select = useCallback((s: AppState) => ({ connected: s.connection.phase === "connected",
    workspace: s.prefs.workspaceKey ?? s.prefs.endpoint, endpoint: s.connection.endpoint,
    instance: s.runtime?.instance,
    running: store.isRunning(sessionId), sending: s.ui.sending,
    servers: store.mcpServerStatuses(sessionId) }), [sessionId]);
  const state = useAppSelector(select);
  const active = useSyncExternalStore(activePluginUi.subscribe, activePluginUi.get);
  const sameChat = active?.session.sessionID === sessionId && active.session.directory === directory;
  const ready = useSyncExternalStore(active?.session.subscribe ?? noop, active ? () => {
    const view = active.session.getView();
    return view.phase === "live" && !!view.snapshot && !view.snapshot.pendingDraft && !view.snapshot.pendingSubmission
      && !view.mode.custom && !view.mode.terminalInput;
  } : notReady);
  const draftReady = useSyncExternalStore(active?.draft.subscribe ?? noop, active ? () => active.draft.getState().kind === "synced" : notReady);
  const notices = useSyncExternalStore(active?.session.subscribe ?? noop, active ? () => active.session.getView().notices ?? EMPTY_NOTICES : noNotices);
  const canRecover = ready && draftReady && active?.session.sessionID === sessionId && active.session.directory === directory;
  const key = JSON.stringify([state.workspace, state.endpoint, state.instance, sessionId, directory]);
  const failed = state.servers.filter(server => server.state === "error");
  const hasFailure = failed.length > 0 || (sameChat && !state.servers.length && notices.some(n => isMcpStartupNotice(n.text)));
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  // Разбуждение эффекта, когда наступила очередь следующей автопопытки.
  const [tick, setTick] = useState(0);
  const live = useRef(true), inFlight = useRef<string | null>(null), currentKey = useRef(key);
  currentKey.current = key;
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  useEffect(() => { setBusy(false); setError(""); }, [key]);
  // A genuine offline → online transition starts a new bounded discovery
  // episode. It never repeats a tool call or interrupts the active turn.
  useEffect(() => {
    let wasOffline = typeof navigator !== "undefined" && navigator.onLine === false;
    const offline = () => { wasOffline = true; };
    const online = () => {
      if (!wasOffline) return;
      wasOffline = false;
      budget.connected(key);
      setTick(value => value + 1);
    };
    window.addEventListener("offline", offline);
    window.addEventListener("online", online);
    return () => { window.removeEventListener("offline", offline); window.removeEventListener("online", online); };
  }, [key]);
  const run = useCallback(async () => {
    if (inFlight.current === key) return;
    inFlight.current = key; setBusy(true); setError("");
    try { await store.recoverMcpConnection(sessionId, directory); }
    catch (e) { if (live.current && currentKey.current === key) setError(errText(e)); }
    finally { if (inFlight.current === key) inFlight.current = null; if (live.current && currentKey.current === key) setBusy(false); }
  }, [sessionId, directory, key]);
  useEffect(() => {
    if (state.servers.length && state.servers.every(server => server.state === "connected")) { budget.connected(key); if (error) setError(""); }
    if (state.connected && canRecover && hasFailure && !state.running && !state.sending && !busy && inFlight.current !== key) {
      // Раньше здесь было ровно одно право на попытку: если сервис не ответил из-за
      // мигнувшей сети, карточка оставалась до конца сессии, хотя сервис уже ожил.
      const wait = budget.waitMs(key);
      if (wait === 0) { if (budget.claim(key)) void run(); }
      else if (Number.isFinite(wait)) {
        const timer = setTimeout(() => setTick(value => value + 1), wait);
        return () => clearTimeout(timer);
      }
    }
  }, [state.connected, state.running, state.sending, state.servers, canRecover, key, busy, hasFailure, run, error, tick]);
  if (!state.connected || (!hasFailure && !busy && !error)) return null;
  const retryHint = Number.isFinite(budget.waitMs(key))
    ? "Пробую подключить заново сам, как только сервис ответит."
    : "Проверьте сервис в настройках или повторите подключение.";
  const message = busy ? "Переподключаю инструменты…"
    : state.running || state.sending ? budget.hasAttempted(key)
      ? "Не все инструменты подключились. Можно повторить подключение после текущего ответа."
      : "Не все инструменты подключились. Повторим подключение после текущего ответа."
      : (error ? error + " " : "Не удалось подключить инструменты. ") + retryHint;
  const label = failed.length ? failed.map(s => SERVICE_NAMES[s.id] ?? s.id).join(", ") : "Подключение инструментов";
  return <div className="mcp-recovery-notice workspace-progress" role="status">
    <span><strong>{label}: </strong>{message} Генерация и другие действия не повторяются.</span>
    <button className="btn small" type="button" disabled={busy || state.running || state.sending || !canRecover} onClick={() => void run()}>Повторить подключение</button>
  </div>;
}
