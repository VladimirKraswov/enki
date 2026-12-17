import { useCallback, useEffect, useRef, useState } from "react";
import { isNative, platform } from "../native/platform";
import { hasActiveSessions } from "../state/activity";
import { store } from "../state/store";
import { takeFolderRecovery } from '../permissions/projectAccess';
import {
  openPermissionSettings,
  permissionRows,
  probeMicrophone,
  requestSystemPermission,
  restartApp,
  shouldOpenPermissionCenter,
  systemPermissionStatus,
  type MicrophoneState,
  type PermissionRow,
  type SystemPermissionStatus,
} from "../permissions/status";

type Props = {
  mode: "startup" | "settings";
  onClose?: () => void;
  attempted?: ReadonlySet<string>;
};

function errText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function stateLabel(row: PermissionRow): string {
  switch (row.state) {
    case "granted":
      return "Разрешено";
    case "missing":
      return "Нужно разрешение";
    case "manual":
      return "Только вручную";
    default:
      return "Не проверено";
  }
}

/**
 * One place for every macOS permission Enki actually uses. It never claims a
 * grant: it shows the preflight result, asks only where an official API exists,
 * and sends the user to the exact Settings pane for the manual ones.
 */
export function PermissionCenter({ mode, onClose, attempted }: Props) {
  const [status, setStatus] = useState<SystemPermissionStatus | null>(null);
  const [microphone, setMicrophone] = useState<MicrophoneState>("unknown");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [restartNeeded, setRestartNeeded] = useState(false);
  const check = useRef(0);
  const [requested, setRequested] = useState<Partial<Record<'screen'|'accessibility', boolean>>>({screen:attempted?.has('screen'),accessibility:attempted?.has('accessibility')});
  const native = isNative();
  const mac = platform() === "macos";
  const active = hasActiveSessions(store.getSnapshot()) || store.getSnapshot().ui.sending;

  const refresh = useCallback(async () => {
    const id = ++check.current;
    try {
      const next = await systemPermissionStatus();
      if (id !== check.current) return;
      setStatus(next);
      setError('');
    } catch (problem) {
      if (id === check.current) setError(errText(problem));
    }
  }, []);

  useEffect(() => {
    void refresh();
    // Returning from System Settings only rechecks; it must not ask or reset TCC.
    const onVisible = () => { if (document.visibilityState === "visible") void refresh(); };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [refresh]);

  const request = async (
    service: "screen" | "accessibility",
    rebind = false,
  ) => {
    setBusy(service);
    setError("");
    setNotice("");
    try {
      const result = await requestSystemPermission(service, rebind);
      setRequested(previous => ({ ...previous, [service]: true }));
      if (result.granted) {
        if (service === 'screen' && result.needs_restart !== false) setRestartNeeded(true);
        setNotice(
          service === "screen"
            ? "Доступ к записи экрана выдан. Для применения macOS может потребоваться перезапуск Enki."
            : "Разрешено управление устройством и доступ к данным.",
        );
      }
      await refresh();
    } catch (problem) {
      setError(errText(problem));
    } finally {
      setBusy(null);
    }
  };

  const checkMicrophone = async () => {
    setBusy("microphone");
    setError("");
    setNotice("");
    try {
      const next = await probeMicrophone();
      setMicrophone(next);
      if (next === "denied") {
        setNotice('Микрофон недоступен. Откройте «Настройки» в строке микрофона.');
      } else if (next === "granted") {
        setNotice("Микрофон доступен.");
      } else {
        setNotice("Микрофон не удалось проверить: проверьте устройство ввода и настройки macOS.");
      }
    } catch (problem) {
      setError(errText(problem));
    } finally {
      setBusy(null);
    }
  };

  const rows = status ? permissionRows(status, microphone) : [];
  const title =
    mode === "startup"
      ? "Проверьте разрешения Enki"
      : "Разрешения macOS";
  const intro =
    mode === "startup"
      ? "Выберите только нужное разрешение. Если переключатель уже включён, нажмите «Проверить снова». Для общения с моделью эти разрешения не нужны."
      : "Здесь собраны только те доступы, которые Enki действительно использует. Выдача доступа всегда остаётся за вами.";

  const body = (
    <div className={`permission-center permission-center-${mode}`}>
      <header className="permission-center-head">
        <div>
          <h2>{title}</h2>
          <p>{intro}</p>
        </div>
        {mode === "startup" && onClose && (
          <button
            className="btn small"
            aria-label="Закрыть проверку разрешений"
            onClick={onClose}
          >
            Позже
          </button>
        )}
      </header>

      {!native || !mac ? (
        <p role="status" className="permission-empty">
          {!native
            ? "Это окно открыто не в приложении Enki."
            : "Системные разрешения macOS проверяются только в приложении Enki на Mac."}
        </p>
      ) : !status ? (
        <p role="status" className="permission-empty">
          Проверка разрешений…
        </p>
      ) : (
        <>
          <ul className="permission-list" aria-label="Разрешения Enki">
            {rows.map((row) => (
              <li key={row.key} className={`permission-row permission-${row.state}`}>
                <div className="permission-copy">
                  <div className="permission-title-line">
                    <b>{row.title}</b>
                    <span className={`permission-state permission-state-${row.state}`}>
                      {stateLabel(row)}
                    </span>
                  </div>
                  <small>{row.why}</small>
                </div>
                <div className="permission-actions">
                  {row.canRequest && (row.key === 'screen' || row.key === 'accessibility') && !requested[row.key] && (
                    <button
                      className="btn small"
                      disabled={busy !== null}
                      onClick={() =>
                        void request(
                          row.key === "screen" ? "screen" : "accessibility",
                        )
                      }
                    >
                      {busy === (row.key === "screen" ? "screen" : "accessibility")
                        ? "Запрос…"
                        : "Запросить"}
                    </button>
                  )}
                  {row.key === "microphone" && (
                    <button
                      className="btn small"
                      disabled={busy !== null}
                      onClick={() => void checkMicrophone()}
                    >
                      {busy === "microphone" ? "Проверка…" : "Проверить"}
                    </button>
                  )}
                  {(row.state === "missing" ||
                    row.state === "manual" ||
                    row.key === "microphone") && (
                    <button
                      className="btn small"
                      disabled={busy !== null}
                      onClick={() => void openPermissionSettings(row.key).catch(problem => setError(errText(problem)))}
                    >
                      Настройки
                    </button>
                  )}
                  {row.canRebind && (
                    <button
                      className="btn small permission-rebind"
                      disabled={busy !== null}
                      title="Удалить только старую запись Enki для этого разрешения и запросить её заново"
                      onClick={() =>
                        void request(
                          row.key === "screen" ? "screen" : "accessibility",
                          true,
                        )
                      }
                    >
                      Перепривязать
                    </button>
                  )}
                </div>
              </li>
            ))}
          </ul>
          {rows.some(row => row.canRebind) && <p className="permission-note">
            Если после обновления переключатель включён, но доступ не работает, сначала нажмите «Проверить снова».
            «Перепривязать» сбросит только выбранное разрешение Enki и запросит его заново.
          </p>}
          {restartNeeded && (
            <div className="permission-restart" role="status">
              <span>
                Для записи экрана macOS может применить доступ только после
                полного перезапуска приложения
                {active ? ". Дождитесь завершения активных задач." : "."}
              </span>
              <button
                className="btn small"
                disabled={busy !== null || active}
                title={active ? "Не останавливайте Enki с активными задачами." : undefined}
                onClick={() => void restartApp().catch((problem) => setError(errText(problem)))}
              >
                Перезапустить Enki
              </button>
            </div>
          )}
        </>
      )}

      {error && (
        <p className="composer-error" role="alert">
          {error}
        </p>
      )}
      {status && ((requested.screen && status.screen_recording === false) || (requested.accessibility && status.accessibility === false)) && (
        <p className="settings-notice" role="status">Если macOS не показала запрос, нажмите «Настройки» у нужного разрешения.</p>
      )}
      {notice && (
        <p className="settings-notice" role="status">
          {notice}
        </p>
      )}

      <footer className="permission-footer">
        {mode === "startup" ? (
          <>
            <button
              className="btn"
              disabled={busy !== null}
              onClick={() => void refresh()}
            >
              Проверить снова
            </button>
            {onClose && (
              <button className="btn" onClick={onClose}>
                Продолжить без изменений
              </button>
            )}
          </>
        ) : (
          <button
            className="btn"
            disabled={busy !== null}
            onClick={() => void refresh()}
          >
            Проверить снова
          </button>
        )}
      </footer>
    </div>
  );

  if (mode === "settings") return body;

  return (
    <div
      className="permission-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="Проверка разрешений macOS"
    >
      {body}
    </div>
  );
}

/** One foreground permission flow at a time. Never reset grants on startup. */
export function PermissionRuntime() {
  const [open, setOpen] = useState(false);
  const [missing, setMissing] = useState('');
  const [problem, setProblem] = useState('');
  const attempted = useRef(new Set<string>());
  const dismissed = useRef(false);
  useEffect(() => {
    if (!isNative() || platform() !== 'macos') return;
    let cancelled=false, running=false, started=false, finished=false;
    let waitingForReturn=false, pendingFocus=false, pendingDenial=false;
    let recovery: (()=>void) | undefined;
    let timer: number;
    const foreground=()=>!cancelled && document.visibilityState==='visible' && document.hasFocus();
    const advance=async(returned:boolean)=>{
      if (!foreground() || (waitingForReturn && !returned)) return;
      if (running) { pendingFocus ||= returned; pendingDenial ||= !returned; return; }
      waitingForReturn=false;
      running=true;
      try {
        if (recovery) {
          if (!returned) return;
          const retry=recovery; recovery=undefined; retry();
        }
        const state=store.getSnapshot();
        recovery=takeFolderRecovery(state.runtime?.host==='local'?state.directory:undefined);
        if (recovery) {
          waitingForReturn=true;
          await openPermissionSettings('files');
          return;
        }
        if (!started || finished || dismissed.current) return;
        const status=await systemPermissionStatus();
        if (!foreground()) return;
        const rows=permissionRows(status).filter(row=>row.canRequest);
        setMissing(rows.map(row=>row.title).join(', '));
        if (!shouldOpenPermissionCenter(status)) { finished=true; return; }
        const service=rows.find(row=>!attempted.current.has(row.key))?.key;
        if (service!=='screen' && service!=='accessibility') return;
        attempted.current.add(service);
        const result=await requestSystemPermission(service,false);
        if (!foreground()) return;
        if (result.granted) timer=window.setTimeout(()=>void advance(false),250);
        else if (result.needs_settings && !pendingFocus) {
          waitingForReturn=true;
          await openPermissionSettings(service);
        }
      } catch (error) {
        if (!cancelled) setProblem(`Не удалось проверить доступ macOS: ${errText(error)}`);
      } finally {
        running=false;
        if (pendingFocus || pendingDenial) {
          const returnedDuringCall=pendingFocus;
          pendingFocus=pendingDenial=false;
          queueMicrotask(()=>void advance(returnedDuringCall));
        }
      }
    };
    const focus=()=>void advance(true);
    const denied=()=>void advance(false);
    window.addEventListener('focus',focus);
    window.addEventListener('enki-folder-denied',denied);
    timer=window.setTimeout(()=>{started=true;void advance(false);},1200);
    return ()=>{
      cancelled=true;window.clearTimeout(timer);
      window.removeEventListener('focus',focus);
      window.removeEventListener('enki-folder-denied',denied);
    };
  }, []);
  if (open) return <PermissionCenter mode="startup" attempted={attempted.current} onClose={() => setOpen(false)} />;
  const dismiss=()=>{dismissed.current=true;setMissing('');setProblem('');};
  return missing || problem ? <aside className="permission-reminder" role="status">
    <span>{problem || `macOS не подтвердила доступ: ${missing}. Для чата он не нужен.`}</span>
    <button className="btn small" onClick={() => { dismiss(); setOpen(true); }}>Проверить</button>
    <button className="btn small" onClick={dismiss}>Позже</button>
  </aside> : null;
}
