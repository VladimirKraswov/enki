import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { attachmentBlob, imageThumbnail, previewKind, type AttachmentSource } from "../attachments/preview";
import { imageRatio, imageThumbnailBlob, useImageVisibility } from "../images/preview";
import { capabilityNative } from "../capabilities/integration";
import { isNative } from "../native/platform";
import { Icon } from "./Icon";
import { safeLabel } from "../state/taskContext";
import { store, useAppSelector } from "../state/store";
import { PdfPreview } from "./PdfPreview";

const GALLERY_PAGE = 40;
type LoadBlob = (file: AttachmentSource, remote: boolean) => Promise<Blob>;

export function AttachmentThumbnail({ file }: { file: AttachmentSource }) {
  const frame = useRef<HTMLSpanElement>(null);
  const visible = useImageVisibility(frame);
  const [src, setSrc] = useState("");
  const source = useMemo(() => imageThumbnail(file), [file.url]);
  useEffect(() => {
    setSrc("");
    if (!visible || !source) return;
    const abort = new AbortController();
    let url: string | undefined;
    void imageThumbnailBlob(() => attachmentBlob({ ...file, url: source }, false), abort.signal).then(blob => {
      if (!blob || abort.signal.aborted) return;
      url = URL.createObjectURL(blob);
      setSrc(url);
    }).catch(() => {});
    return () => { abort.abort(); if (url) URL.revokeObjectURL(url); };
  }, [source, visible]);
  return <span ref={frame} className="attachment-thumbnail">
    {src && visible ? <img src={src} alt="" loading="lazy" decoding="async" onError={() => setSrc("")} /> : <Icon name="file" size={20} />}
  </span>;
}

export function AttachmentViewer({ files, initialKey, onClose, loadMore, loading, hasMore, historyError, loadAll, historyCursor, loadBlob = attachmentBlob, generated = false }: {
  files: AttachmentSource[]; initialKey?: string; onClose: () => void; loadMore?: () => void; loading?: boolean;
  hasMore?: boolean; historyError?: string | null; loadAll?: boolean; historyCursor?: string | null; loadBlob?: LoadBlob; generated?: boolean;
}) {
  const { endpoint, directory, sessionID } = useAppSelector(s => ({ endpoint: s.prefs.endpoint, directory: s.directory, sessionID: s.activeSessionId }));
  const scope = JSON.stringify([endpoint, directory, sessionID]);
  const firstScope = useRef(scope), dialog = useRef<HTMLDialogElement>(null), prior = useRef(document.activeElement as HTMLElement | null);
  const [selected, setSelected] = useState(initialKey ?? files[0]?.key);
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(() => Math.floor(Math.max(0, files.findIndex(file => file.key === initialKey)) / GALLERY_PAGE));
  const selectedIndex = files.findIndex(file => file.key === selected);
  const file = files[selectedIndex] ?? files[0];
  const filtered = files.filter(item => item.name.toLocaleLowerCase().includes(query.toLocaleLowerCase()));
  const effectivePage = Math.min(page, Math.max(0, Math.ceil(filtered.length / GALLERY_PAGE) - 1));
  const start = effectivePage * GALLERY_PAGE;
  const gallery = filtered.slice(start, start + GALLERY_PAGE);
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => { element?.close(); if (prior.current?.isConnected) prior.current.focus(); };
  }, []);
  useEffect(() => { if (scope !== firstScope.current) onClose(); }, [scope, onClose]);
  const pages = useRef(0), lastCursor = useRef<string | null>(null);
  useEffect(() => {
    if (loadAll && hasMore && historyCursor && lastCursor.current !== historyCursor && !loading && !historyError && pages.current < 100) {
      lastCursor.current = historyCursor; pages.current++; loadMore?.();
    }
  }, [loadAll, hasMore, loading, historyError, historyCursor, loadMore]);
  const move = (delta: number) => {
    const next = files[Math.max(0, selectedIndex) + delta];
    if (next) {
      const position = filtered.indexOf(next);
      if (position >= 0) setPage(Math.floor(position / GALLERY_PAGE));
      setSelected(next.key);
    }
  };
  if (scope !== firstScope.current) return null;
  return createPortal(<dialog ref={dialog} className="attachment-viewer" aria-label={generated ? "Созданные изображения" : "Файлы сессии"}
    onKeyDown={event => {
      if (event.key === "Escape") event.stopPropagation();
      if (!generated || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey || (event.target as HTMLElement).closest('input, .attachment-preview-content')) return;
      if (event.key === "ArrowLeft" || event.key === "ArrowRight") { event.preventDefault(); move(event.key === "ArrowLeft" ? -1 : 1); }
    }}
    onCancel={event => { event.preventDefault(); onClose(); }}
    onClick={event => {
      if (event.target !== dialog.current || !dialog.current) return;
      const bounds = dialog.current.getBoundingClientRect();
      if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) onClose();
    }}>
    <header><strong>{generated ? "Изображения" : "Файлы"} · {files.length}{loading ? " · Загрузка…" : ""}</strong>
      <button className="icon-btn" aria-label="Закрыть просмотр файлов" onClick={onClose}><Icon name="close" /></button>
    </header>
    <div className={`attachment-viewer-body${generated && files.length === 1 ? " single-image" : ""}`}>
      {(!generated || files.length > 1) && <aside aria-label="Список файлов">
        {(!generated || files.length > GALLERY_PAGE) && <input type="search" aria-label="Найти файл" placeholder="Найти файл…" value={query}
          onChange={event => { setQuery(event.target.value); setPage(0); }} />}
        <div className="attachment-gallery">{gallery.map(item => <button key={item.key} className="attachment-gallery-item"
          aria-pressed={file?.key === item.key} onClick={() => setSelected(item.key)}>
          <AttachmentThumbnail file={item} /><span title={safeLabel(item.name)}>{safeLabel(item.name)}</span>
        </button>)}</div>
        {!filtered.length && <p>Файлов нет.</p>}
        {start > 0 && <button className="btn small" onClick={() => setPage(effectivePage - 1)}>Предыдущие файлы</button>}
        {start + GALLERY_PAGE < filtered.length && <button className="btn small" onClick={() => setPage(effectivePage + 1)}>Следующие файлы</button>}
        {hasMore && <button className="btn small" disabled={loading} onClick={loadMore}>{loading ? "Загрузка…" : "Загрузить более ранние вложения"}</button>}
        {historyError && <p role="alert">{historyError}</p>}
      </aside>}
      <section className="attachment-preview">
        <div className="attachment-preview-toolbar">
          <span title={file?.name}>{file ? safeLabel(file.name) : "Выберите файл"}</span>
          {(!generated || files.length > 1) && <>
            <button className="icon-btn" aria-label="Предыдущий файл" disabled={selectedIndex <= 0} onClick={() => move(-1)}><Icon name="chevron" style={{ transform: "rotate(180deg)" }} /></button>
            <button className="icon-btn" aria-label="Следующий файл" disabled={!file || Math.max(0, selectedIndex) >= files.length - 1} onClick={() => move(1)}><Icon name="chevron" /></button>
          </>}
        </div>
        {file && <FilePreview key={file.key} file={file} remote={!!store.currentHost()} loadBlob={loadBlob} generated={generated} />}
      </section>
    </div>
  </dialog>, document.body);
}

export function OriginalExport({ file, data, copy }: { file: AttachmentSource; data: { blob: Blob; url: string }; copy?: boolean }) {
  const [state, setState] = useState<"idle" | "saving" | "saved" | "failed">("idle");
  const busy = useRef(false);
  const name = copy ? 'asset-' + file.name : file.name;
  if (!isNative()) return <a className="btn small" href={data.url} download={safeLabel(name)}>Скачать PNG</a>;
  const save = async () => {
    if (busy.current) return;
    busy.current = true;
    setState("saving");
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => typeof reader.result === "string" ? resolve(reader.result) : reject();
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(data.blob);
      });
      const saved = await capabilityNative<boolean>("image_export", { name, dataUrl });
      setState(saved ? "saved" : "idle");
    } catch { setState("failed"); }
    finally { busy.current = false; }
  };
  return <>
    <button className="btn small" type="button" disabled={state === "saving"} onClick={() => void save()}>
      {state === "saving" ? "Сохранение…" : copy ? "Сохранить копию…" : "Сохранить PNG…"}
    </button>
    {state === "saved" && <span role="status">Копия сохранена</span>}
    {state === "failed" && <span role="alert">Не удалось сохранить копию. Выберите другую папку или повторите.</span>}
  </>;
}

function FilePreview({ file, remote, loadBlob, generated }: { file: AttachmentSource; remote: boolean; loadBlob: LoadBlob; generated: boolean }) {
  const [data, setData] = useState<{ blob: Blob; url: string; text?: string } | null>(null);
  const [error, setError] = useState(""), [zoom, setZoom] = useState(1), [attempt, setAttempt] = useState(0);
  const kind = previewKind(file.mime);
  const dragging = useRef<{ pointer: number; x: number; y: number; left: number; top: number } | null>(null);
  useEffect(() => {
    let active = true, url = "";
    setData(null); setError("");
    void loadBlob(file, remote).then(async blob => {
      const text = kind === "text" ? await blob.slice(0, 200000).text() : undefined;
      if (!active) return;
      url = URL.createObjectURL(blob);
      setData({ blob, url, text });
    }).catch(() => { if (active) setError("Не удалось открыть файл. Он может быть удалён или недоступен."); });
    return () => { active = false; if (url) URL.revokeObjectURL(url); };
  }, [file.url, file.mime, remote, kind, loadBlob, attempt]);
  const endDrag = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    if (dragging.current?.pointer === event.pointerId) dragging.current = null;
  }, []);
  if (error) return <div className="attachment-preview-empty">
    <p role="alert">{error}</p>
    <button className="btn small" onClick={() => setAttempt(value => value + 1)}>Повторить</button>
  </div>;
  if (!data) return generated ? <div className="attachment-preview-empty generated-viewer-wait" role="status">
    <span className="image-canvas" style={{ aspectRatio: imageRatio(file.width, file.height) }} aria-hidden><span className="image-skeleton-shimmer" /></span>
    <span>Загрузка оригинала…</span></div> : <p role="status" className="attachment-preview-empty">Загрузка…</p>;
  return <>
    <div className={`attachment-preview-meta${generated ? " generated-original-actions" : ""}`}><span>{(data.blob.size / 1024).toLocaleString("ru", { maximumFractionDigits: 1 })} КБ</span>
      {generated && <OriginalExport file={file} data={data} />}
      {kind === "image" && <>
        <button className="btn small" aria-label="Уменьшить изображение" disabled={zoom <= .5} onClick={() => setZoom(value => Math.max(.5, value - .25))}>−</button>
        <button className="btn small" onClick={() => setZoom(1)}>Вписать</button>
        <button className="btn small" aria-label="Увеличить изображение" disabled={zoom >= 4} onClick={() => setZoom(value => Math.min(4, value + .25))}>+</button>
      </>}
    </div>
    <div className={`attachment-preview-content ${kind}${kind === "image" && zoom > 1 ? " can-pan" : ""}`}
      tabIndex={kind === "image" ? 0 : undefined} aria-label={kind === "image" ? "Область изображения" : undefined}
      onPointerDown={event => {
        if (kind !== "image" || zoom <= 1 || event.button !== 0) return;
        const element = event.currentTarget;
        dragging.current = { pointer: event.pointerId, x: event.clientX, y: event.clientY, left: element.scrollLeft, top: element.scrollTop };
        element.setPointerCapture(event.pointerId);
      }}
      onPointerMove={event => {
        const drag = dragging.current;
        if (!drag || drag.pointer !== event.pointerId) return;
        event.currentTarget.scrollLeft = drag.left + drag.x - event.clientX;
        event.currentTarget.scrollTop = drag.top + drag.y - event.clientY;
      }}
      onPointerUp={endDrag} onPointerCancel={endDrag} onLostPointerCapture={endDrag}>
      {kind === "image" ? <img src={data.url} alt={safeLabel(file.name)} decoding="async" draggable={false}
        width={file.width} height={file.height}
        style={{ width: zoom === 1 ? undefined : `${zoom * 100}%`, maxWidth: zoom === 1 ? "100%" : "none", maxHeight: zoom === 1 ? "100%" : "none" }}
        onError={() => setError("Изображение повреждено или не поддерживается.")} />
        : kind === "pdf" ? <PdfPreview blob={data.blob} />
        : kind === "text" ? <><pre>{data.text}</pre>{data.blob.size > 200000 && <p>Показаны первые 200 КБ.</p>}</>
        : kind === "audio" ? <audio controls src={data.url} />
        : kind === "video" ? <video controls src={data.url} />
        : <p>Предпросмотр этого формата недоступен.</p>}
    </div>
  </>;
}
