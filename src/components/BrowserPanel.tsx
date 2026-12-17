import { useEffect, useRef, useState, type CSSProperties } from "react";
import { BrowserAuthDialog, exactBrowserInput } from "./BrowserAuthDialog";
import { Icon } from "./Icon";
import { safeExternalUrl } from "../util/markdown";
import { browserNative } from "../browser/integration";
import { browserEnabled } from "../browser/preferences";
import { browserPoint, parseFrame, frameForSession, olderBrowserFrame, browserChrome, browserInputTarget, compatiblePointerFrame, type BrowserFrame } from "../browser/view";
import { BrowserPixels } from "../browser/pixels";
import { InputQueue, TEXT_LIMIT_BYTES, WHEEL_LIMIT, textBytes } from "../browser/inputQueue";
import { attachmentDrafts, attachmentScope } from "../attachments/drafts";
import { focusComposer, fileChooserOpen, subscribeFileChooser } from "../attachments/composerBridge";
import { isNative, platform } from "../native/platform";
import { isLocalComputer } from "../state/computer";
import { store, useAppSelector } from "../state/store";
import type { AppState } from "../state/types";
import { presentations, presentationKey } from "./browserPresentationState";

const FRAME_MS = 150, IDLE_FRAME_MS = 250, MAX_BACKOFF_MS = 800;
const INPUT_FRAME_MS = 16, ANIMATION_FRAME_MS = 40, ACTIVITY_MS = 350, WHEEL_BATCH_MS = 16;
const PIXEL_ACTIONS = new Set(["click", "drag", "wheel", "text", "key", "copy", "dialog"]);
const POINTER_ACTIONS = new Set(["click", "drag", "wheel"]);
const DURING_SCROLL = new Set(["wheel", "text", "key", "copy"]);
const selectPanel = (s: AppState) => ({
  endpoint: s.prefs.endpoint, workspaceKey: s.prefs.workspaceKey, browser: s.prefs.browser,
  browserWidth: s.prefs.layout?.browserWidth, open: s.ui.browserOpen,
  activeSessionId: s.activeSessionId, directory: s.directory,
});
const NAV_KEYS = ["Enter", "Tab", "Backspace", "Delete", "Escape", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown"];
/** Frames nobody can see are not fetched: hidden window or a native file chooser in front. */
const suspended = () => document.hidden || fileChooserOpen();

export function BrowserPanel() {
  const app = useAppSelector(selectPanel);
  const [frame, setFrame] = useState<ReturnType<typeof browserChrome>>();
  const [address, setAddress] = useState("");
  const [error, setError] = useState("");
  const [auth, setAuth] = useState<{url:string; id:string; scopeKey:string}>();
  const authUrl = auth?.url;
  const [authError, setAuthError] = useState("");
  const authenticating = useRef(false);
  const [frameError, renderFrameError] = useState("");
  const frameIssue = useRef("");
  function setFrameError(message: string) {
    if (frameIssue.current !== message) { frameIssue.current = message; renderFrameError(message); }
  }
  const [working, setWorking] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const savedWidth = app.browserWidth;
  const preferredWidth = Number.isFinite(savedWidth) ? Math.max(280, Math.min(1100, savedWidth)) : 420;
  const [dragWidth, setDragWidth] = useState<number>();
  const panel = useRef<HTMLElement>(null);
  const widthDrag = useRef<{ x: number; initial: number; max: number; width: number } | undefined>(undefined);
  const widthLimit = () => Math.max(280, Math.min(1100,
    (panel.current?.parentElement?.getBoundingClientRect().width || window.innerWidth) - (window.innerWidth > 1100 ? 280 : 48)));
  const resizeWidth = (width: number) => Math.round(Math.max(280, Math.min(widthLimit(), width)));
  const commitWidth = (width: number) => { store.setLayout({ browserWidth: resizeWidth(width) }); setDragWidth(undefined); };
  const [resizing, renderResizing] = useState(false);
  const sizing = useRef(false);
  function setResizing(value: boolean) {
    if (sizing.current !== value) { sizing.current = value; renderResizing(value); }
  }
  const [changingMode, setChangingMode] = useState(false);
  const [detaching, setDetaching] = useState(false);
  const [scrolling, setScrolling] = useState(false);
  const [dialogText, setDialogText] = useState("");
  const [deciding, setDeciding] = useState(false);
  const decision = useRef(false);
  useEffect(() => { setDialogText(''); }, [frame?.blocked?.id, frame?.pageId, frame?.scopeKey]);
  const scrollPending = useRef<{pageId?:string;revision?:number;scrollRevision?:number} | null>(null);
  const wheelInFlight = useRef(false);
  const interactiveUntil = useRef(0);
  const detachPending = useRef(false);
  const viewport = useRef<{ width: number; height: number } | undefined>(undefined);
  const surface = useRef<HTMLDivElement>(null);
  const pixelsHost = useRef<HTMLDivElement>(null);
  const pixels = useRef<BrowserPixels | undefined>(undefined);
  const gesture = useRef<{x:number;y:number;clientX:number;clientY:number;rect:DOMRect;seen:BrowserFrame;
    pointerId:number;button:string;id:number;live?:boolean} | undefined>(undefined);
  const sequence = useRef(0);
  const refreshFrame = useRef<(() => void) | undefined>(undefined);
  const latestFrame = useRef<BrowserFrame | undefined>(undefined);
  const screen = useRef<HTMLDivElement>(null);
  const editingAddress = useRef(false);
  const alive = useRef(true);
  const generation = useRef(0);
  const local = isNative() && isLocalComputer(app.endpoint, !!store.currentHost()) && browserEnabled({ browser:app.browser });
  // User actions share the daemon's tool queue. A failed action is never replayed.
  const focusUncertain = useRef(false);
  const queue = useRef<InputQueue | null>(null);
  queue.current ??= new InputQueue(async ({ action, args }) => {
    if (!alive.current || !browserEnabled(store.state.prefs) || !isLocalComputer(store.state.prefs.endpoint, !!store.currentHost())) return;
    const epoch = generation.current;
    const current = () => alive.current && epoch === generation.current;
    // Check at dispatch, not enqueue: a preceding focus click can fail after
    // the user has already typed or pressed Enter. Never replay these keys.
    const tab = action === 'key' && args.key === 'Tab';
    if (focusUncertain.current && !tab && ["text", "key", "copy"].includes(action)) {
      setError("Ввод не отправлен: предыдущее нажатие не подтверждено. Нажмите на нужное поле ещё раз.");
      return;
    }
    const pointing = action === "click" || action === "drag";
    const wheel = action === "wheel";
    if (wheel) wheelInFlight.current = true;
    else if (!args.phase) setWorking(true);
    try {
      const result = await browserNative<{text?:string; scrollRevision?:number; navigationFailure?:string; challengeId?:string}>("browser_input", { action, args });
      if (current()) {
        if (pointing || tab) focusUncertain.current = false;
        if (action === "navigate" && result?.navigationFailure === "http-auth-required" && result.challengeId && typeof args.scopeKey === "string") {
          const url = safeExternalUrl(String(args.url ?? "").trim());
          if (url && /^https?:/.test(url)) { setAuthError(""); setAuth({url,id:result.challengeId,scopeKey:args.scopeKey}); setAddress(url); }
        }
        if (wheel && scrollPending.current && typeof result?.scrollRevision === "number")
          scrollPending.current.scrollRevision = result.scrollRevision;
        if (action === "copy" && result?.text) await navigator.clipboard.writeText(result.text);
        setError("");
      }
    }
    catch (e) { if (current()) {
      if (pointing || tab) {
        focusUncertain.current = true;
        // Only a NEW Tab after the refusal may establish keyboard focus.
        queue.current?.clearWhere(item => ['text','key','copy'].includes(item.action));
      }
      if (args.phase) {
        if (gesture.current?.id === args.gesture) gesture.current = undefined;
        queue.current?.clearWhere(item => item.action === 'drag' && item.args.gesture === args.gesture);
        if (screen.current) delete screen.current.dataset.pressed;
      }
      setError(e instanceof Error ? e.message : String(e));
      if (wheel) { scrollPending.current = null; setScrolling(false); }
    } }
    finally {
      if (current()) {
        if (wheel) {
          wheelInFlight.current = false;
          const painted = pixels.current?.frame;
          if (painted) decoded(painted);
        } else if (!args.phase) setWorking(false);
        interactiveUntil.current = Date.now() + ACTIVITY_MS;
        refreshFrame.current?.();
      }
    }
  }, undefined, WHEEL_BATCH_MS);
  useEffect(() => {
    generation.current++;
    alive.current = local;
    focusUncertain.current = false;
    latestFrame.current = undefined; setFrame(undefined); setWorking(false); setError(""); setAuth(undefined); setFrameError("");
    editingAddress.current = false; scrollPending.current = null; setScrolling(false);
    wheelInFlight.current = false; interactiveUntil.current = 0;
    if (!local || !pixelsHost.current) return;
    const projection = new BrowserPixels(pixelsHost.current, decoded);
    pixels.current = projection;
    let signature: string | undefined;
    const resetInput = () => {
      generation.current++;
      focusUncertain.current = false;
      gesture.current = undefined;
      wheelInFlight.current = false;
      scrollPending.current = null;
      interactiveUntil.current = 0;
      if (screen.current) delete screen.current.dataset.pressed;
      queue.current?.clear();
      setScrolling(false);
      setAuth(undefined);
      setWorking(false);
    };
    let cancelled = false, failures = 0, first = true, active = true, inFlight = false, refreshPending = false, requestFull = false;
    let motionUntil = 0;
    const nextFrameDelay = () => {
      const now = Date.now();
      if (now < interactiveUntil.current) return INPUT_FRAME_MS;
      if (now < motionUntil) return ANIMATION_FRAME_MS;
      return active ? FRAME_MS : IDLE_FRAME_MS;
    };
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      if (cancelled) return;
      // The first frame always loads; afterwards nothing is captured while nobody can see it.
      if (!first && suspended()) return;
      first = false; inFlight = true;
      try {
        const previous = latestFrame.current;
        const knownImage = !requestFull && previous?.imageKey;
        const raw = await browserNative<unknown>("browser_view", knownImage ? { knownImage } : undefined);
        if (cancelled) return;
        const next = parseFrame(raw, previous?.image, previous);
        requestFull = false;
        if (!frameForSession(next, store.engineIdFor(), app.activeSessionId)) {
          if (signature !== undefined) { setFrame(undefined); resetInput(); projection.clear(); }
          signature = undefined; latestFrame.current = undefined;
        } else if (!olderBrowserFrame(next, previous)) {
          if (previous && (next.instanceId !== previous.instanceId || next.scopeKey !== previous.scopeKey || next.pageId !== previous.pageId)) {
            projection.clear(); resetInput();
            setChangingMode(false);
            setResizing(false);
          }
          active = next.busy;
          if (!next.stale && previous?.image && next.image && next.image !== previous.image) motionUntil = Date.now() + ACTIVITY_MS;
          latestFrame.current = next;
          const chrome = browserChrome(next);
          const key = JSON.stringify(chrome);
          if (signature !== key) { signature = key; setFrame(chrome); }
          if (next.image) projection.offer(next);
          else if (!next.browserOpen || (previous?.pageId && next.pageId !== previous.pageId)) projection.clear();
          setFrameError(""); failures = 0;
          if (next.geometryRevision === undefined && viewport.current?.width === next.width && viewport.current?.height === next.height) setResizing(false);
        }
      } catch {
        failures++;
        requestFull = true;
        if (!cancelled) setFrameError("Нет свежего кадра. Проверьте подключение браузера.");
      }
      inFlight = false;
      const urgent = refreshPending; refreshPending = false;
      // A failing service is not hammered continuously, but the panel must not
      // look frozen either: retry soon while the last frame stays on screen.
      if (!cancelled && !suspended()) timer = setTimeout(() => void poll(), failures ? Math.min(MAX_BACKOFF_MS, FRAME_MS * failures) : urgent ? 0 : nextFrameDelay());
    };
    refreshFrame.current = () => {
      if (cancelled || failures) return;
      if (inFlight) { refreshPending = true; return; }
      clearTimeout(timer); void poll();
    };
    const onVisibility = () => {
      clearTimeout(timer);
      if (suspended()) { gesture.current = undefined; return; }
      if (inFlight) refreshPending = true;
      else void poll();
    };
    const stopChooser = subscribeFileChooser(onVisibility);
    document.addEventListener('visibilitychange', onVisibility);
    void poll();
    return () => {
      stopChooser(); document.removeEventListener('visibilitychange', onVisibility);
      projection.clear(); pixels.current = undefined; refreshFrame.current = undefined; gesture.current = undefined;
      cancelled = true; alive.current = false; generation.current++; queue.current?.clear(); clearTimeout(timer);
    };
  }, [local, app.activeSessionId, app.endpoint, app.workspaceKey, app.directory, app.browser?.nodeProgram]);
  // Never overwrite an address the user is typing; show the real URL otherwise.
  useEffect(() => {
    if (!editingAddress.current && !frame?.url?.startsWith("chrome-error:")) setAddress(authUrl ?? frame?.url ?? "");
  }, [frame?.url, authUrl]);
  async function answerDialog(accept:boolean) {
    const seen = latestFrame.current, pending = seen?.blocked;
    if (!local || decision.current || !seen?.scopeKey || pending?.kind !== 'dialog' || pending.id !== frame?.blocked?.id ||
        seen.pageId !== frame?.pageId || seen.scopeKey !== frame?.scopeKey || detachPending.current) return;
    const epoch = generation.current;
    decision.current = true; setDeciding(true);
    const expected = { ...browserInputTarget(seen), dialogId:pending.id };
    const prompt = accept && pending.type === 'prompt' ? {promptText:dialogText} : {};
    try {
      await browserNative('browser_input',{action:'dialog',args:{scopeKey:seen.scopeKey,expected,accept,...prompt}});
      if (epoch === generation.current) { setError(''); setDialogText(''); }
    } catch {
      if (epoch === generation.current) setError('Не удалось подтвердить ответ на диалог. Проверьте состояние страницы.');
    } finally {
      decision.current = false; setDeciding(false); refreshFrame.current?.();
    }
  }
  function input(action: string, args: Record<string, unknown> = {}, seen = POINTER_ACTIONS.has(action)
    ? pixels.current?.frame : latestFrame.current) {
    const pageInput = PIXEL_ACTIONS.has(action);
    if (!local || !seen?.scopeKey || frame?.busy || changingMode || detachPending.current) {
      if (action === "navigate") setError(frame?.busy ? "Браузер выполняет действие агента. Повторите переход после завершения." : "Браузер ещё не готов к переходу. Проверьте состояние панели.");
      return;
    }
    if (frame?.blocked?.kind === 'dialog') return;
    if (pageInput && (widthDrag.current || resizing || (scrollPending.current && !DURING_SCROLL.has(action)))) return;
    const pointer = action === "click" || action === "drag";
    if (pointer && !compatiblePointerFrame(seen, latestFrame.current)) {
      refreshFrame.current?.();
      return;
    }
    if (PIXEL_ACTIONS.has(action) && action !== "dialog" && (!frame?.hasImage || frameError)) return;
    if (action === "text" && textBytes(String(args.text ?? "")) > TEXT_LIMIT_BYTES) {
      setError("Текст больше 16 КБ панель не вставляет. Поручите ввод агенту через инструменты браузера.");
      return;
    }
    const target = browserInputTarget(seen, pointer);
    const tabId = action === "select" || action === "close" ? seen.tabs.find(tab => tab.index === args.index)?.id : undefined;
    const expected = target && tabId ? { ...target, tabId } : target;
    if (!queue.current?.push({ action, args: { ...args, scopeKey: seen.scopeKey, ...(expected ? { expected } : {}) } })) {
      setError("Слишком много действий ждут выполнения. Дождитесь обновления страницы.");
      return;
    }
    if (["navigate","new","select","close","back","forward","reload"].includes(action)) setAuth(undefined);
    if (action === "navigate") editingAddress.current = false;
    if (action === "wheel" && !scrollPending.current) {
      scrollPending.current = { pageId: seen.pageId, revision: seen.revision,
        scrollRevision: seen.scrollRevision === undefined ? undefined : seen.scrollRevision + 1 };
      setScrolling(true);
    }
  }
  function dragPhase(start: NonNullable<typeof gesture.current>, phase: 'start'|'move'|'end'|'cancel', x = start.x, y = start.y) {
    input('drag', { x:start.x, y:start.y, endX:x, endY:y, phase, button:start.button, gesture:start.id }, start.seen);
  }
  function cancelGesture() {
    const start = gesture.current;
    gesture.current = undefined;
    if (screen.current) delete screen.current.dataset.pressed;
    if (start?.live) dragPhase(start, 'cancel');
  }
  function decoded(next: BrowserFrame) {
    if (next.stale) return;
    if (viewport.current?.width === next.width && viewport.current?.height === next.height) setResizing(false);
    const pending = scrollPending.current;
    if (!pending || next.busy || wheelInFlight.current || queue.current?.hasWaiting("wheel")) return;
    const updated = pending.scrollRevision === undefined ? next.revision !== pending.revision
      : next.scrollRevision !== undefined && next.scrollRevision >= pending.scrollRevision;
    if (next.pageId !== pending.pageId || updated) { scrollPending.current = null; setScrolling(false); }
  }
  const latestInput = useRef(input);
  latestInput.current = input;
  useEffect(() => {
    const node = screen.current;
    if (!node) return;
    const wheel = (event: WheelEvent) => {
      event.preventDefault(); event.stopPropagation();
      const seen = pixels.current?.frame;
      // Pinch gestures are not a request to scroll the remote page.
      if (event.ctrlKey) return;
      const dx = event.deltaX * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? node.clientWidth : 1);
      const dy = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? node.clientHeight : 1);
      const cap = (n: number) => Math.max(-WHEEL_LIMIT, Math.min(WHEEL_LIMIT, n));
      if (!seen || !Number.isFinite(dx) || !Number.isFinite(dy) || (!dx && !dy)) return;
      const rect = pixels.current?.image?.getBoundingClientRect();
      const point = rect && browserPoint(event.clientX, event.clientY, rect, seen);
      if (!point) return;
      latestInput.current('wheel', { ...point, ...(dx ? { dx: cap(dx) } : {}), dy: cap(dy) }, seen);
    };
    node.addEventListener("wheel", wheel, { passive: false });
    return () => node.removeEventListener("wheel", wheel);
  }, [local]);
  // Reflow the actual page, not just its picture. Debounce drag/zoom bursts;
  // discard pending old input and unlock only when the matching frame arrives.
  useEffect(() => {
    if (!local || !frame?.scopeKey || !surface.current || dragWidth !== undefined || typeof ResizeObserver === "undefined") return;
    const epoch = generation.current;
    let timer: ReturnType<typeof setTimeout>, cancelled = false;
    const observer = new ResizeObserver(([entry]) => {
      if (cancelled || detachPending.current || latestFrame.current?.blocked?.kind === 'dialog' || !entry || entry.contentRect.width < 1 || entry.contentRect.height < 1) return;
      const next = { width: Math.max(320, Math.min(1920, Math.round(entry.contentRect.width))), height: Math.max(240, Math.min(1200, Math.round(entry.contentRect.height))) };
      if (viewport.current?.width === next.width && viewport.current?.height === next.height) return;
      viewport.current = next; queue.current?.clearWhere(item => PIXEL_ACTIONS.has(item.action)); gesture.current = undefined;
      if (screen.current) delete screen.current.dataset.pressed;
      setResizing(true);
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (cancelled || detachPending.current) return;
        const scopeKey = latestFrame.current?.scopeKey;
        if (!scopeKey) return;
        void browserNative("browser_input", { action: "resize", args: { ...next, scopeKey } }).then(() => {
          if (!cancelled && epoch === generation.current) refreshFrame.current?.();
        }).catch(e => {
          if (!cancelled && epoch === generation.current && viewport.current === next) {
            viewport.current = undefined;
            setResizing(false);
            setError(`Не удалось изменить размер страницы. ${String(e)}`);
            refreshFrame.current?.();
          }
        });
      }, 200);
    });
    observer.observe(surface.current);
    return () => { cancelled = true; clearTimeout(timer); observer.disconnect(); viewport.current = undefined; };
  }, [local, app.endpoint, frame?.scopeKey, frame?.instanceId, frame?.pageId, dragWidth !== undefined]);
  async function changeMode(mode: "fast" | "human") {
    if (!frame?.scopeKey) return;
    setChangingMode(true); queue.current?.clear();
    const epoch = generation.current;
    try {
      await browserNative("browser_input", { action: "mode", args: { mode, scopeKey: frame?.scopeKey } });
      if (alive.current && epoch === generation.current) { store.setBrowserSettings({ mode }); setError(""); }
    } catch (e) { if (epoch === generation.current) setError(e instanceof Error ? e.message : String(e)); }
    finally { if (epoch === generation.current) setChangingMode(false); }
  }
  async function detach() {
    if (!local || !frame?.scopeKey || detachPending.current || resizing || changingMode || working || scrollPending.current) return;
    detachPending.current = true; setDetaching(true); queue.current?.clear();
    const epoch = generation.current;
    try {
      await browserNative("browser_monitor", { action: "detach", scopeKey:frame?.scopeKey });
      if (alive.current && epoch === generation.current) store.setUi({ browserOpen: false });
    } catch {
      if (alive.current && epoch === generation.current) setError("Не удалось открыть окно наблюдения. Браузер остаётся в панели.");
    } finally {
      detachPending.current = false;
      if (alive.current && epoch === generation.current) setDetaching(false);
    }
  }
  const sharing = useRef(false);
  const [addingFrame, setAddingFrame] = useState(false);
  async function attachDisplayedFrame() {
    if (sharing.current) return;
    const current = store.state, seen = pixels.current?.frame, latest = latestFrame.current;
    if (!local || store.currentHost() || current.ui.sending || !seen?.image || !seen.scopeKey || !latest || frameIssue.current ||
        seen.stale || latest.stale || seen.scopeKey !== latest.scopeKey || seen.instanceId !== latest.instanceId || seen.pageId !== latest.pageId || seen.url !== latest.url ||
        !frameForSession(seen, store.engineIdFor(), current.activeSessionId) || seen.scope?.directory !== (current.directory ?? '') ||
        current.prefs.endpoint !== app.endpoint || current.prefs.workspaceKey !== app.workspaceKey) {
      setError("Кадр не добавлен. Дождитесь страницы в исходном чате."); return;
    }
    const scope = attachmentScope(app.workspaceKey ?? app.endpoint, current.directory, current.activeSessionId);
    const epoch = generation.current;
    sharing.current = true; setAddingFrame(true); setError("");
    try {
      const file = new File([Uint8Array.from(atob(seen.image), char => char.charCodeAt(0))], 'кадр-браузера.jpg', {type:'image/jpeg'});
      await attachmentDrafts.add(scope, [file]);
      if (epoch === generation.current && alive.current && store.state.activeSessionId === current.activeSessionId && store.state.directory === current.directory && store.state.prefs.workspaceKey === current.prefs.workspaceKey && store.state.prefs.endpoint === current.prefs.endpoint) {
        store.setUi({ toast: 'Кадр добавлен в черновик. Напишите, на что обратить внимание.' });
        focusComposer(scope);
      }
    } catch (e) { if (epoch === generation.current && alive.current) setError(`Не удалось добавить кадр: ${String(e)}`); }
    finally { sharing.current = false; if (alive.current) setAddingFrame(false); }
  }
  const locked = !frame?.scopeKey || !!frame?.busy || frame?.blocked?.kind === 'dialog' || changingMode || detaching;
  const mode = frame?.mode ?? app.browser?.mode ?? "fast";
  const cursor = frame?.cursor;
  return <section ref={panel} className={`browser-panel${expanded ? " expanded" : ""}${dragWidth !== undefined ? " resizing-width" : ""}`} style={{ "--browser-panel-width": `${dragWidth ?? preferredWidth}px` } as CSSProperties} aria-label="Встроенный браузер">
    {!expanded && <div className="browser-panel-resizer" role="separator" tabIndex={0}
      aria-label="Ширина браузерной панели" aria-orientation="vertical" aria-valuemin={280} aria-valuemax={widthLimit()} aria-valuenow={dragWidth ?? preferredWidth}
      title="Перетащите, чтобы изменить ширину; стрелки ← → для точной настройки"
      onPointerDown={e => {
        if (e.button !== 0) return;
        e.preventDefault(); e.currentTarget.setPointerCapture(e.pointerId);
        const initial = panel.current?.getBoundingClientRect().width || preferredWidth;
        widthDrag.current = { x: e.clientX, initial, max: widthLimit(), width: initial };
        queue.current?.clear();
        setDragWidth(initial);
      }}
      onPointerMove={e => {
        const drag = widthDrag.current; if (!drag) return;
        drag.width = Math.round(Math.max(280, Math.min(drag.max, drag.initial + drag.x - e.clientX)));
        setDragWidth(drag.width);
      }}
      onPointerUp={e => {
        const drag = widthDrag.current; if (!drag) return;
        widthDrag.current = undefined; commitWidth(drag.width);
        if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
      }}
      onPointerCancel={() => { widthDrag.current = undefined; setDragWidth(undefined); }}
      onLostPointerCapture={() => { widthDrag.current = undefined; setDragWidth(undefined); }}
      onKeyDown={e => {
        const width = panel.current?.getBoundingClientRect().width || preferredWidth;
        const step = e.shiftKey ? 40 : 10;
        if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
          e.preventDefault(); commitWidth(width + (e.key === "ArrowLeft" ? step : -step));
        } else if (e.key === "Home" || e.key === "End") {
          e.preventDefault(); commitWidth(e.key === "Home" ? 280 : widthLimit());
        }
      }} />}

    <header className="browser-chrome">
      <div className="browser-tabs" role="tablist" aria-label="Вкладки браузера">{frame?.tabs.map(tab => <div className={`browser-tab${tab.active ? " active" : ""}`} key={tab.index}>
        <button role="tab" aria-selected={tab.active} disabled={locked} title={tab.title || "Новая вкладка"} onClick={() => input("select", { index: tab.index })}><Icon name="browser" size={14}/><span>{tab.title || "Новая вкладка"}</span></button>
        <button aria-label={`Закрыть вкладку ${tab.title || tab.index + 1}`} disabled={locked} onClick={() => input("close", { index: tab.index })}><Icon name="close" size={12}/></button>
      </div>)}{!frame?.tabs.length && <span className="browser-empty-tab">Браузер</span>}<button className="icon-btn" aria-label="Новая вкладка браузера" disabled={!local || locked} onClick={() => input("new")}><Icon name="plus" size={16}/></button></div>
      <div className="browser-window-actions">{isNative() && platform() === "macos" && <button className="icon-btn" title="Личный браузер справа" aria-label="Личный браузер справа" onClick={() => { void browserNative("browser_personal_panel").then(() => store.setUi({ browserOpen:false })).catch(e => setError(String(e))); }}><Icon name="browser" size={16}/></button>}<button className="icon-btn" aria-label="Вынести браузер в окно наблюдения" title="Отдельное окно только для наблюдения" disabled={!local || detaching || resizing || changingMode || working || scrolling} onClick={() => void detach()}><Icon name="popout" size={16}/></button><button className="icon-btn" aria-label={expanded ? "Свернуть браузер" : "Развернуть браузер"} aria-pressed={expanded} onClick={() => setExpanded(!expanded)}><Icon name="expand" size={15}/></button><button className="icon-btn" aria-label="Закрыть панель браузера" onClick={() => { presentations.set(presentationKey(), "hidden"); store.setUi({ browserOpen: false }); }}><Icon name="panel" size={16}/></button></div>
    </header>
    {!local ? <p role="status">Браузер доступен только на этом компьютере, когда управление включено.</p> : <>
      <form className="browser-address" onSubmit={e => { e.preventDefault(); input("navigate", { url: address }); }}>
        <button type="button" aria-label="Назад в браузере" disabled={locked} onClick={() => input("back")}><Icon name="back" size={16}/></button>
        <button type="button" aria-label="Вперёд в браузере" disabled={locked} onClick={() => input("forward")}><Icon name="forward" size={16}/></button>
        <button type="button" aria-label="Обновить страницу" disabled={locked} onClick={() => input("reload")}><Icon name="refresh" size={16}/></button>
        <input aria-label="Адрес браузера" value={address} placeholder="https://…" {...exactBrowserInput}
          onChange={e => { editingAddress.current = true; setAddress(e.target.value); }}
          onBlur={() => { editingAddress.current = false; }}
          onKeyDown={e => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === "Enter") { e.preventDefault(); e.stopPropagation(); if (!e.repeat) input("navigate", { url: e.currentTarget.value }); }
            if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); editingAddress.current = false; setAddress(frame?.url || ""); }
          }}/>
        <button className="browser-go" aria-label="Перейти по адресу" disabled={locked}><Icon name="forward" size={15}/></button>
        <button type="button" aria-label="Открыть в системном браузере" title="Открыть в обычном браузере; вход и cookies отдельные" disabled={!frame?.url || !/^https?:/.test(frame.url) || !safeExternalUrl(frame.url)} onClick={() => {
          const url = safeExternalUrl(frame?.url ?? null);
          if (url && /^https?:/.test(url)) void import("@tauri-apps/plugin-opener").then(({openUrl}) => openUrl(url)).catch(() => setError("Не удалось открыть системный браузер."));
        }}><Icon name="popout" size={15}/></button>
        <select className="browser-mode" aria-label="Режим работы браузера" title={mode === "human" ? "Полная эмуляция: клики мышью, ввод клавиатурой" : "Быстрый: структура страницы и точные действия"} value={mode} disabled={changingMode || frame?.busy} onChange={e => void changeMode(e.target.value as "fast" | "human")}><option value="fast">Быстрый</option><option value="human">Эмуляция</option></select>
      </form>
      {auth && <BrowserAuthDialog key={auth.id} origin={new URL(auth.url).origin} pending={working} blocked={!!frame?.busy}
        error={authError} onCancel={() => { editingAddress.current = true; setAuth(undefined); }} onSubmit={(username,password) => {
          if (authenticating.current || working || frame?.busy || frame?.scopeKey !== auth.scopeKey) return;
          const epoch = generation.current;
          authenticating.current = true; setWorking(true); setAuthError("");
          void browserNative<{authenticated?:boolean;navigationFailure?:string}>("browser_input", {action:"http-auth",args:{scopeKey:auth.scopeKey,id:auth.id,username,password}}).then(result => {
            if (epoch !== generation.current) return;
            if (result.authenticated) setAuth(undefined);
            else if (result.navigationFailure === "http-auth-expired") { setAuth(undefined); setError("Запрос входа устарел. Откройте адрес заново."); }
            else setAuthError("Логин или пароль не принят. Проверьте данные и повторите вход.");
          }).catch(() => { if (epoch === generation.current) setAuthError("Не удалось выполнить вход. Попробуйте ещё раз."); }).finally(() => {
            authenticating.current = false;
            if (epoch === generation.current) { setWorking(false); refreshFrame.current?.(); }
          });
        }}/>}
      {frame?.blocked?.kind === "dialog" && <div className="browser-dialog" role="group" aria-label="Страница ждёт ответа на диалог">
        <p>{frame.blocked.type === 'beforeunload' ? 'Уйти со страницы? Несохранённые изменения могут пропасть.' : frame.blocked.type === 'alert' ? 'Страница показывает уведомление.' : frame.blocked.type === 'prompt' ? 'Страница просит ввести текст.' : 'Страница ждёт подтверждения.'}</p>
        {frame.blocked.message && <p dir="auto" style={{whiteSpace:'pre-wrap',overflowWrap:'anywhere',maxHeight:'20vh',overflow:'auto'}}>Сообщение сайта: {frame.blocked.message}</p>}
        {frame.blocked.type === "prompt" && <input aria-label="Текст ответа" value={dialogText} maxLength={1024} onChange={e => setDialogText(e.target.value)}/>}
        <button type="button" className="btn small" disabled={deciding} onClick={() => void answerDialog(true)}>{frame.blocked.type === 'beforeunload' ? 'Уйти со страницы' : frame.blocked.type === 'alert' ? 'Закрыть' : 'Принять'}</button>
        {frame.blocked.type !== 'alert' && <button type="button" className="btn small" disabled={deciding} onClick={() => void answerDialog(false)}>{frame.blocked.type === 'beforeunload' ? 'Остаться' : 'Отклонить'}</button>}
      </div>}
      <div ref={surface} className="browser-scroll">
      {frame?.busy && <p className="browser-error" role="status">Браузер выполняет действие агента.</p>}
      {frame?.rateLimited && !error && !frameError && !frame.busy && <p className="browser-error" role="status">Сайт ограничил частоту запросов (429). Не повторяйте отправку сразу. Дождитесь разрешения сайта.</p>}
      {(error || frameError) && <p className="browser-error" role="alert">{error || frameError}</p>}
      <div ref={screen} className={`browser-screen${(frameError || resizing) ? " stale" : ""}`} tabIndex={0} role="application"
        aria-label="Страница браузера: клик, ввод и прокрутка. Shift+Tab — выйти из страницы."
        onPointerDown={e => {
          if (gesture.current || ![0,1,2].includes(e.button) || !pixels.current?.image || frame?.busy || resizing || scrollPending.current || frameError) return;
          const seen = pixels.current?.frame;
          const rect = pixels.current.image.getBoundingClientRect();
          const p = seen && browserPoint(e.clientX, e.clientY, rect, seen);
          if (!seen || !p || !compatiblePointerFrame(seen, latestFrame.current)) { refreshFrame.current?.(); return; }
          e.preventDefault(); e.currentTarget.focus({ preventScroll: true });
          e.currentTarget.setPointerCapture?.(e.pointerId);
          e.currentTarget.dataset.pressed = "true";
          gesture.current = {...p, clientX:e.clientX, clientY:e.clientY, rect, seen, pointerId:e.pointerId,
            button:['left','middle','right'][e.button], id:++sequence.current};
        }}
        onContextMenu={e => e.preventDefault()}
        onPointerMove={e => {
          const start = gesture.current;
          if (!start || start.pointerId !== e.pointerId || !start.seen.imageKey || !pixels.current?.image) return;
          if (!start.live && Math.hypot(e.clientX-start.clientX,e.clientY-start.clientY) <= 3) return;
          const rect = pixels.current.image.getBoundingClientRect();
          if (rect.left !== start.rect.left || rect.top !== start.rect.top || rect.width !== start.rect.width || rect.height !== start.rect.height ||
              !compatiblePointerFrame(start.seen, pixels.current.frame)) return cancelGesture();
          const p = browserPoint(e.clientX,e.clientY,rect,start.seen);
          if (!p) return cancelGesture();
          e.preventDefault();
          dragPhase(start,start.live ? 'move' : 'start',p.x,p.y);
          start.live = true;
        }}
        onPointerUp={e => {
          if (gesture.current?.pointerId !== e.pointerId) return;
          delete e.currentTarget.dataset.pressed;
          const start = gesture.current;
          if (!start || !pixels.current?.image || !compatiblePointerFrame(start.seen, pixels.current.frame)) return cancelGesture();
          e.preventDefault();
          const rect = pixels.current.image.getBoundingClientRect();
          if (rect.left !== start.rect.left || rect.top !== start.rect.top || rect.width !== start.rect.width || rect.height !== start.rect.height) return cancelGesture();
          const p = browserPoint(e.clientX, e.clientY, rect, start.seen);
          if (!p) return cancelGesture();
          gesture.current = undefined;
          if (start.live) return dragPhase(start,'end',p.x,p.y);
          if (start.button !== 'left') return;
          if (Math.hypot(e.clientX-start.clientX,e.clientY-start.clientY) > 3)
            input("drag", {x:start.x,y:start.y,endX:p.x,endY:p.y}, start.seen);
          else input("click", {x:start.x,y:start.y}, start.seen);
        }}
        onPointerCancel={cancelGesture} onLostPointerCapture={cancelGesture} onBlur={cancelGesture}
        onPaste={e => { e.preventDefault(); input("text", { text: e.clipboardData.getData("text/plain") }); }}
        onKeyDown={e => {
          // IME composition is not projected; half-composed keys must not reach the page.
          if (e.nativeEvent.isComposing) return;
          if (e.ctrlKey || e.metaKey) { if (e.key.toLowerCase() === "c") { e.preventDefault(); input("copy"); } else if (e.key.toLowerCase() === "a") { e.preventDefault(); input("key", { key: "ControlOrMeta+a" }); } return; }
          // Shift+Tab leaves the projection (no keyboard trap); a plain Tab moves focus inside the page.
          if (e.key === "Tab" && e.shiftKey) return;
          if (e.key.length === 1 && !e.altKey) { e.preventDefault(); input("text", { text: e.key }); }
          else if (NAV_KEYS.includes(e.key)) { e.preventDefault(); input("key", { key: e.key }); }
        }}>
        <div ref={pixelsHost} className="browser-pixels"/>
        {!frame?.hasImage && <p>{app.open ? "Запускаю встроенный браузер…" : "Откройте браузер кнопкой в верхней панели или задайте адрес страницы."}</p>}
        {cursor && frame?.width && frame?.height && <div className={`browser-agent-cursor ${cursor.owner}`} style={{ left: cursor.x, top: cursor.y }} aria-label={cursor.owner === "agent" ? "Курсор агента" : "Курсор пользователя"}><span>➤</span><small>{cursor.owner === "agent" ? "Агент" : "Вы"}</small></div>}
      </div></div>
      <footer><span className={`browser-status-dot${locked ? " busy" : ""}`}/><span role="status">{frame?.blocked?.kind === "crash" ? "Страница упала — переподключаю" : frame?.blocked?.kind === "dialog" ? "Жду решения по диалогу" : scrolling ? "Обновляю после прокрутки…" : resizing ? "Подстраиваю страницу…" : changingMode ? "Меняю режим…" : frame?.busy ? "Агент действует…" : working ? "Выполняю…" : frame?.stale ? "Страница не отвечает — показан последний кадр" : mode === "human" ? "Эмуляция · мышь и клавиатура" : "Быстрый · точные действия"}</span><button type="button" className="btn" title="Приложить изображение страницы к черновику этого чата, без отправки" disabled={addingFrame || !frame?.hasImage || !!frameError || !!frame.stale || !app.activeSessionId} onClick={() => void attachDisplayedFrame()}>{addingFrame ? 'Добавляю…' : 'Кадр в чат'}</button><span className="browser-viewport">{frame?.width && `${frame.width} × ${frame.height}`}</span></footer>
    </>}
  </section>;
}
