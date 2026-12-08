// "Отправить в удалённую сессию": pick another Enki on the Hub, then either an
// existing chat there or a new one, and hand the text to that device's Runtime.
// Delivery is honest: the command state comes from the Hub, and a lost answer is
// never retried blindly.
import { useEffect, useRef, useState } from "react";
import type { Session } from "../api/types";
import { store, useAppState } from "../state/store";
import { Icon } from "./Icon";
import { remoteOverview, remoteCommand, sendToSession, createRemoteSession, createRemoteProject, pasteToSession, modelRef,
  type RemoteDevice, type RemoteSession } from "../hub/remote";
import { pathBasename } from "../util/paths";

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const TERMINAL = new Set(["done", "error", "failed"]);
const UUID = /^[A-Za-z0-9_.:-]{1,200}$/;

export function RemoteSendDialog() {
  const s = useAppState();
  const source = s.ui.remoteSend;
  return source ? <RemoteSendForm key={`${s.prefs.workspaceKey ?? s.prefs.endpoint}:${source.id}`} source={source} /> : null;
}

function RemoteSendForm({ source }: { source: Session }) {
  const [devices, setDevices] = useState<RemoteDevice[]>([]);
  const [deviceId, setDeviceId] = useState("");
  const [mode, setMode] = useState<"existing" | "new" | "project">("existing");
  const [sessionId, setSessionId] = useState("");
  const [directory, setDirectory] = useState("");
  const [projectName, setProjectName] = useState("");
  const [text, setText] = useState("");
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [receipt, setReceipt] = useState<{ state: string; detail: string } | null>(null);
  const poll = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const close = () => { if (!sending) { clearTimeout(poll.current); store.setUi({ remoteSend: null }); } };
  const device = devices.find(d => d.id === deviceId);
  const sessions = device?.overview?.sessions ?? [];
  const projects = device?.overview?.projects ?? [];
  const target = sessions.find(item => item.id === sessionId);
  const canCreateProject = device?.overview?.capabilities?.createProject === true;

  async function load() {
    setLoading(true); setError("");
    try {
      const overview = await remoteOverview();
      const list = (overview.devices ?? []).filter(d => d.online !== false && d.overview);
      setDevices(list);
      if (!list.some(d => d.id === deviceId)) setDeviceId("");
    } catch (e) { setError(`${errorText(e)} Обновите подключение к Hub и повторите.`); }
    finally { setLoading(false); }
  }
  useEffect(() => { void load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, []);
  useEffect(() => () => clearTimeout(poll.current), []);
  useEffect(() => { setSessionId(""); setDirectory(""); }, [deviceId]);

  async function watch(id: string, run: boolean) {
    let failures = 0;
    const tick = async () => {
      try {
        const card = await remoteCommand(id);
        failures = 0;
        if (TERMINAL.has(card.state)) {
          const result = card.result as { error?: string; session?: {id?:string;directory?:string}; project?: {directory?:string}; queued?:boolean } | null | undefined;
          const failure = result?.error;
          const destination = result?.session?.id ? ` Новый чат: ${result.session.id}${result.session.directory ? ` · ${result.session.directory}` : ''}.` : '';
          setReceipt(card.state === "done" && !failure
            ? { state: "accepted", detail: run
                ? (result?.queued ? 'Запрос добавлен в очередь выбранного чата.' : 'Устройство приняло запрос. Завершение работы ещё не подтверждено.') + destination
                : "Текст доставлен в поле ввода получателя. Агент не запущен — отправит человек." }
            : { state: "failed", detail: failure || "Устройство не выполнило запрос." });
          setSending(false);
          return;
        }
        setReceipt({ state: "pending", detail: "Передано в Hub, жду устройство…" });
      } catch { if (++failures > 5) { setSending(false); setReceipt({ state: "unknown", detail: "Ответ Hub потерялся. Проверьте сессию на получателе перед повтором." }); return; } }
      poll.current = setTimeout(() => void tick(), 800);
    };
    await tick();
  }

  async function send(run: boolean) {
    if (!device || !text.trim() || sending) return;
    if (mode !== "existing" && !run) return;
    setSending(true); setError("");
    try {
      if (mode === "existing") {
        if (!target) throw new Error("Выберите сессию получателя.");
        const { id } = run ? await sendToSession(device.id, target, text.trim()) : await pasteToSession(device.id, target, text.trim());
        await watch(id, run);
      } else if (mode === "project") {
        if (!canCreateProject) throw new Error('Обновите Enki на устройстве получателя.');
        const { id } = await createRemoteProject(device.id, projectName, text.trim());
        await watch(id, true);
      } else {
        const { id } = await createRemoteSession(device.id, directory, text.trim());
        await watch(id, true);
      }
    } catch (e) { setError(errorText(e)); setSending(false); }
  }

  const ready = !!device && !!text.trim() && (mode === "project" ? canCreateProject && !!projectName.trim() : mode === "new" ? projects.includes(directory) : !!target);

  return <div className="modal-overlay" onKeyDown={e => { if (e.key === "Escape") close(); }}>
    <div className="modal handoff-modal" role="dialog" aria-modal="true" aria-label="Отправить в удалённую сессию">
      <div className="handoff-heading"><h3>Отправить в удалённую сессию</h3><button className="icon-btn" aria-label="Закрыть отправку" disabled={sending} onClick={close}><Icon name="close"/></button></div>
      <p className="handoff-source">Из «{source.title}»<small className="project-path">{source.directory}</small></p>
      {!receipt && <>
        <div className="handoff-filters">
          <label>Устройство получателя<select aria-label="Устройство получателя" value={deviceId} disabled={loading || sending} onChange={e => setDeviceId(e.target.value)}>
            <option value="">{loading ? "Загрузка…" : devices.length ? "Выберите устройство…" : "Нет доступных устройств"}</option>
            {devices.map(d => <option key={d.id} value={d.id}>{d.name}{d.appVersion ? ` · ${d.appVersion}` : ""}</option>)}
          </select></label>
          <label>Куда отправить<select aria-label="Способ отправки" value={mode} disabled={sending} onChange={e => setMode(e.target.value as "existing" | "new" | "project")}>
            <option value="existing">В существующую сессию</option>
            <option value="new">Новая сессия в существующем проекте</option>
            <option value="project">Новый проект и новая сессия</option>
          </select></label>
        </div>
        {mode === "existing"
          ? <div className="handoff-targets" aria-label="Сессии получателя">{sessions.map(item => <button key={item.id} className={`handoff-target${sessionId === item.id ? " selected" : ""}`} aria-pressed={sessionId === item.id} disabled={sending} onClick={() => setSessionId(item.id)}>
              <Icon name="chat" size={16}/><span><b>{item.title || "Без названия"}</b><small>{item.directory}</small></span>{sessionId === item.id && <Icon name="check" size={16}/>}
            </button>)}
            {!loading && !sessions.length && <p className="empty-hint">На этом устройстве нет открытых сессий. Создайте новую или выберите другое устройство.</p>}
          </div>
          : mode === 'project' ? <label>Имя нового проекта<input className="handoff-project-name" aria-label="Имя нового проекта" value={projectName} maxLength={120} disabled={sending} onChange={e=>setProjectName(e.target.value)}/></label>
          : <label>Папка проекта на получателе{directory
              ? <select aria-label="Папка проекта" value={directory} disabled={sending} onChange={e => setDirectory(e.target.value)}>{projects.map(dir => <option key={dir} value={dir}>{pathBasename(dir)} — {dir}</option>)}</select>
              : <select aria-label="Папка проекта" value="" disabled={sending || !projects.length} onChange={e => setDirectory(e.target.value)}>
                  {!projects.length && <option value="">Нет проектов на устройстве</option>}
                  <option value="">Выберите папку…</option>
                  {projects.map(dir => <option key={dir} value={dir}>{pathBasename(dir)} — {dir}</option>)}
                </select>}
            </label>}
        <label>Запрос<textarea aria-label="Текст запроса" placeholder="Что нужно сделать в сессии на другом компьютере…" rows={4} maxLength={200000} value={text} disabled={sending} onChange={e => setText(e.target.value)}/></label>
        {mode === 'project' && device && !canCreateProject && <p className="handoff-note">Обновите Enki на устройстве получателя для создания проекта.</p>}
        {mode !== 'existing' && <p className="handoff-note">Запрос запустится в новой сессии на получателе. Существующие чаты не меняются.</p>}
        {mode === "existing" && target && !modelRef(target) && <p className="handoff-note">У выбранной сессии не записана модель: «Переслать и выполнить» недоступно, «Только переслать» работает.</p>}
      </>}
      {receipt && <div className="handoff-receipt" role="status">
        <h4>{receipt.state === "accepted" ? "Запрос отправлен" : receipt.state === "pending" ? "Отправляю…" : receipt.state === "failed" ? "Получатель не выполнил запрос" : "Доставка не подтверждена"}</h4>
        <p>{device?.name}{mode === "existing" && target ? ` · ${target.title}` : ""}</p>
        <p>{receipt.detail}</p>
      </div>}
      {error && <p className="handoff-error" role="alert">{error}</p>}
      <div className="btn-row">
        <button className="btn" disabled={sending} onClick={close}>{receipt ? "Закрыть" : "Отмена"}</button>
        {!receipt && <>
          <button className="btn" disabled={!ready || sending || mode !== "existing" || !target}
            title={mode !== "existing" ? "Для новой сессии сразу запускается работа" : "Текст появится в поле ввода получателя, агент не запустится"}
            onClick={() => void send(false)}>Только переслать</button>
          <button className="btn primary" disabled={!ready || sending || (mode === "existing" && !!target && !modelRef(target))} onClick={() => void send(true)}>{sending ? "Отправляю…" : "Переслать и выполнить"}</button>
        </>}
        {receipt && <button className="btn primary" onClick={close}>Готово</button>}
      </div>
    </div>
  </div>;
}

export function remoteDeviceLabel(device: RemoteDevice) {
  const name = device.name?.trim();
  return name && UUID.test(name) ? name : device.name || device.id.slice(0, 8);
}

export function remoteSessionLabel(session: RemoteSession) {
  return session.title?.trim() || "Без названия";
}
