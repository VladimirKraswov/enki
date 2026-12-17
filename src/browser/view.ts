export interface BrowserFrame {
  browserOpen: boolean; busy: boolean; mode?: "fast" | "human";
  tabs: { id?: string; index: number; url: string; title: string; active: boolean }[];
  url?: string; title?: string; image?: string; width?: number; height?: number;
  pageId?: string; revision?: number;
  instanceId?: string;
  imageKey?: string;
  imageUnchanged?: boolean;
  geometryRevision?: number; scrollRevision?: number;
  scope?: { directory: string; engine: string; sessionID: string } | null;
  scopeKey?: string;
  cursor?: { x: number; y: number; owner: "agent" | "user"; action: string; at: number } | null;
  /** A page that cannot paint or answer: a native dialog is open or its renderer crashed. */
  blocked?: { kind: "dialog" | "crash"; type?: string; id?: string; message?: string } | null;
  /** The daemon kept the last painted frame because the page did not answer in time. */
  rateLimited?: boolean;
  stale?: boolean;
  staleReason?: string;
}
export function parseFrame(value: unknown, validatedImage?: string, retained?: BrowserFrame): BrowserFrame {
  if (!value || typeof value !== "object") throw new Error("Некорректный кадр браузера.");
  let f = value as BrowserFrame;
  if ((f.imageKey !== undefined && (typeof f.imageKey !== 'string' || !/^[a-f0-9]{32}$/.test(f.imageKey)))
      || (f.imageUnchanged !== undefined && typeof f.imageUnchanged !== 'boolean'))
    throw new Error('Некорректный ключ кадра браузера.');
  if (f.imageUnchanged) {
    if (!f.browserOpen || f.image !== undefined || !f.imageKey || !retained?.image || retained.imageKey !== f.imageKey
        || !f.pageId || f.pageId !== retained.pageId || !f.scopeKey || f.scopeKey !== retained.scopeKey
        || !f.instanceId || f.instanceId !== retained.instanceId || f.width !== retained.width || f.height !== retained.height)
      throw new Error('Нет исходного изображения браузера.');
    f = { ...f, image: retained.image };
    validatedImage = retained.image;
  }
  if (typeof f.browserOpen !== "boolean" || typeof f.busy !== "boolean" || !Array.isArray(f.tabs)
      || f.tabs.length > 128 || f.tabs.some(t => !t || !Number.isInteger(t.index) || t.index < 0 || t.index >= 128 || (t.id !== undefined && (typeof t.id !== "string" || !/^[0-9]{1,20}$/.test(t.id))) || typeof t.title !== "string" || typeof t.url !== "string" || typeof t.active !== "boolean")
      || new Set(f.tabs.map(t => t.index)).size !== f.tabs.length)
    throw new Error("Некорректные вкладки браузера.");
  const ids = f.tabs.flatMap(t => t.id ? [t.id] : []);
  if (new Set(ids).size !== ids.length) throw new Error("Повторяющиеся страницы браузера.");
  if (f.image !== undefined && (typeof f.image !== "string" || f.image.length > 8_000_000 || (f.image !== validatedImage && !/^[A-Za-z0-9+/=]+$/.test(f.image))
      || !Number.isFinite(f.width) || !Number.isFinite(f.height) || f.width! < 1 || f.width! > 1920 || f.height! < 1 || f.height! > 1200))
    throw new Error("Некорректное изображение браузера.");
  if (f.mode !== undefined && !["fast", "human"].includes(f.mode)) throw new Error("Некорректный режим браузера.");
  if (f.url !== undefined && typeof f.url !== "string") throw new Error("Некорректный адрес.");
  if (f.title !== undefined && typeof f.title !== "string") throw new Error("Некорректный заголовок.");
  if (f.scope != null && (typeof f.scope !== "object" || !["opencode", "pi"].includes(f.scope.engine)
      || typeof f.scope.directory !== "string" || typeof f.scope.sessionID !== "string" || !/^[A-Za-z0-9_-]{1,200}$/.test(f.scope.sessionID))) throw new Error("Некорректная сессия браузера.");
  if (f.scopeKey !== undefined && (typeof f.scopeKey !== "string" || f.scopeKey.length > 10000)) throw new Error("Некорректная привязка браузера.");
  if (f.pageId !== undefined && (typeof f.pageId !== "string" || !Number.isSafeInteger(f.revision) || f.revision! < 0)) throw new Error("Некорректное состояние страницы.");
  if (f.instanceId !== undefined && (typeof f.instanceId !== "string" || f.instanceId.length > 128)) throw new Error("Некорректный экземпляр браузера.");
  if ((f.geometryRevision !== undefined || f.scrollRevision !== undefined)
    && ![f.geometryRevision, f.scrollRevision].every(value => Number.isSafeInteger(value) && value! >= 0))
    throw new Error("Некорректная геометрия браузера.");
  if (f.cursor && (!Number.isFinite(f.cursor.x) || !Number.isFinite(f.cursor.y) || !["agent", "user"].includes(f.cursor.owner)))
    throw new Error("Некорректный курсор.");
  if (f.blocked != null && (typeof f.blocked !== "object" || !["dialog", "crash"].includes(f.blocked.kind)
      || (f.blocked.type !== undefined && typeof f.blocked.type !== "string"))) throw new Error("Некорректное состояние страницы.");
  if (f.blocked?.message !== undefined && (typeof f.blocked.message !== 'string' || f.blocked.message.length > 1500)) throw new Error('Некорректный текст диалога.');
  if (f.blocked?.id !== undefined && (typeof f.blocked.id !== 'string' || !/^[a-f0-9]{32}$/.test(f.blocked.id))) throw new Error('Некорректный диалог страницы.');
  if (f.rateLimited !== undefined && typeof f.rateLimited !== 'boolean') throw new Error('Некорректный статус страницы.');
  if (f.stale !== undefined && typeof f.stale !== "boolean") throw new Error("Некорректный признак устаревшего кадра.");
  return f;
}

export function olderBrowserFrame(next: BrowserFrame, previous?: BrowserFrame): boolean {
  return !!previous && next.instanceId === previous.instanceId && next.scopeKey === previous.scopeKey
    && next.revision !== undefined && previous.revision !== undefined && next.revision < previous.revision;
}

export function browserChrome(frame: BrowserFrame) {
  const { image, imageKey: _imageKey, imageUnchanged: _imageUnchanged, revision: _revision, geometryRevision: _geometry, scrollRevision: _scroll, ...chrome } = frame;
  if (chrome.staleReason === "paint") { delete chrome.stale; delete chrome.staleReason; }
  return { ...chrome, hasImage: !!image };
}

export function samePointerGeometry(frame: BrowserFrame, latest?: BrowserFrame): boolean {
  return !!latest && !frame.stale && !latest.stale && frame.instanceId === latest.instanceId
    && frame.scopeKey === latest.scopeKey && frame.pageId === latest.pageId && frame.url === latest.url
    && frame.width === latest.width && frame.height === latest.height
    && frame.geometryRevision === latest.geometryRevision && frame.scrollRevision === latest.scrollRevision;
}

export function samePointerFrame(frame: BrowserFrame, latest?: BrowserFrame): boolean {
  return !!latest && samePointerGeometry(frame, latest)
    && (frame.imageKey === undefined ? frame.revision === latest.revision && frame.image === latest.image : frame.imageKey === latest.imageKey);
}

/** The current runtime can prove local pointer pixels even if a remote caret blinked. */
export function compatiblePointerFrame(frame: BrowserFrame, latest?: BrowserFrame): boolean {
  return samePointerFrame(frame, latest) || (frame.geometryRevision !== undefined && !!frame.imageKey && samePointerGeometry(frame, latest));
}

export function browserInputTarget(frame?: BrowserFrame, pointer = false) {
  if (!frame?.pageId) return undefined;
  const { pageId, revision, url, width, height, instanceId, geometryRevision, scrollRevision } = frame;
  return { pageId, revision, url, width, height, ...(instanceId !== undefined ? { instanceId } : {}),
    ...(pointer && frame.imageKey ? { imageKey: frame.imageKey } : {}),
    ...(geometryRevision !== undefined ? { geometryRevision, scrollRevision } : {}) };
}
export function browserPoint(clientX: number, clientY: number, rect: { left: number; top: number; width: number; height: number }, frame: BrowserFrame) {
  if (!frame.width || !frame.height || rect.width <= 0 || rect.height <= 0) return null;
  const x = (clientX - rect.left) * frame.width / rect.width;
  const y = (clientY - rect.top) * frame.height / rect.height;
  return x >= 0 && y >= 0 && x < frame.width && y < frame.height ? { x, y } : null;
}

/** Missing/foreign scope never renders a legacy shared browser in a chat. */
export function frameForSession(frame: BrowserFrame, engine: string, sessionID: string | null) {
  return !!sessionID && frame.scope?.engine === engine && frame.scope?.sessionID === sessionID;
}
