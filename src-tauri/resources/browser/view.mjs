// Trusted pixel projection of the real browser. Remote HTML never enters the
// privileged Desktop WebView. No extra listener, exposed CDP or injected script.
import { randomBytes } from 'node:crypto';

// CDP metadata describes the surface, not necessarily the bitmap delivered
// during a resize. Read the JPEG SOF marker without decoding a whole frame.
export function matchesBitmap(image, width, height) {
  const bytes = Buffer.from(image.slice(0, 4096), 'base64');
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return false;
  let i = 2;
  while (i + 4 <= bytes.length && bytes[i++] === 0xff) {
    while (bytes[i] === 0xff) i++;
    const marker = bytes[i++];
    if (i + 2 > bytes.length || marker === 0xda || marker === 0xd9) return false;
    const length = bytes.readUInt16BE(i);
    if (length < 2) return false;
    if ([0xc0, 0xc1, 0xc2].includes(marker))
      return length >= 8 && i + 7 <= bytes.length && bytes.readUInt16BE(i + 3) === height && bytes.readUInt16BE(i + 5) === width;
    i += length;
  }
  return false;
}

export function projectFrame(frame, knownImage) {
  if (!frame.image || !frame.imageKey || frame.imageKey !== knownImage) return frame;
  const { image: _image, ...metadata } = frame;
  return { ...metadata, imageUnchanged: true };
}

// Cache exact RGB rectangles, not an authorization to click. Every input still
// obtains fresh pixels and checks geometry/scroll/page after comparison.
export function pointerPixelProof(load = async () => (await import('jpeg-js')).default) {
  let previous = [];
  return async (before, after, seen, args, method) => {
    try {
      const jpeg = await load();
      const { width, height } = seen;
      const endX = method === 'desktop/drag' ? args.endX : args.x;
      const endY = method === 'desktop/drag' ? args.endY : args.y;
      const left = Math.max(0, Math.floor(Math.min(args.x, endX)) - 16);
      const right = Math.min(width, Math.ceil(Math.max(args.x, endX)) + 17);
      const top = Math.max(0, Math.floor(Math.min(args.y, endY)) - 16);
      const bottom = Math.min(height, Math.ceil(Math.max(args.y, endY)) + 17);
      if (!(right > left && bottom > top)) return false;
      const region = `${width}:${height}:${left}:${right}:${top}:${bottom}`;
      const next = [];
      function pixels(image) {
        const hit = previous.find(item => item.region === region && item.image === image);
        if (hit) { next.push(hit); return hit.rgb; }
        const frame = jpeg.decode(Buffer.from(image, 'base64'), {maxResolutionInMP:3, maxMemoryUsageInMB:48, useTArray:true, formatAsRGBA:false});
        if (frame.width !== width || frame.height !== height || frame.data.length !== width*height*3) throw new Error('Geometry changed');
        const stride = (right-left)*3;
        const rgb = Buffer.allocUnsafe(stride*(bottom-top));
        for (let y=top; y<bottom; y++) {
          const offset = (y*width+left)*3;
          rgb.set(frame.data.subarray(offset,offset+stride), (y-top)*stride);
        }
        if (image.length <= 512*1024 && rgb.length <= 32*1024) next.push({region,image,rgb});
        return rgb;
      }
      const equal = pixels(before).equals(pixels(after));
      previous = next;
      return equal;
    } catch { return false; }
  };
}

export function createView(getContext, { castIdleMs = 6000 } = {}) {
  let active;
  let cursor;
  let busy = false;
  let attached;
  let revision = 0;
  let geometryRevision = 0;
  let scrollRevision = 0;
  let changedAt = 0;
  const versions = [{ at: 0, revision, geometryRevision, scrollRevision }];
  let observationEpoch = 0;
  let interruptionEpoch = 0;
  let navigationEpoch = 0;
  const screenshotStarts = new WeakMap();
// Page titles are re-read for every tab on every frame, but a title only
// changes on navigation or a same-document title update. Caching removes N CDP
// round trips per frame and, with a deadline, stops one unresponsive renderer
// from stalling the whole projection.
const titles = new WeakMap();
// A page that awaits a native dialog or whose renderer crashed cannot paint or
// answer. Report that state instead of leaving the panel silently frozen.
const blocked = new WeakMap();
const TITLE_TTL_MS = 1500;
const TITLE_TIMEOUT_MS = 400;
const FRAME_BUDGET_MS = 1600;
// Chromium pushes pixels only when the page actually paints. A screencast is
// therefore cheaper and fresher than screenshot polling: no CDP screenshot per
// poll, bounded probes while the page is static, and frames appear as soon as
// something changes. A screenshot stays as the fallback path.
const CAST_PAINT_GRACE_MS = 180;
// A quiet static page and a stalled encoder look identical to CDP. Bound
// reuse by actual paint/screenshot time, never by the observer's poll time.
const PAINT_PROBE_MS = 2000;
const casts = new WeakMap();
const castIdle = new WeakMap();
const castStarts = new WeakMap();
const castEpochs = new WeakMap();
  const watched = new WeakSet();
  let mode = 'fast';
  let size = { width: 1280, height: 800 };
  const observed = new WeakMap();
  const geometry = value => JSON.stringify([pageId(value), value.url(), value.viewportSize(), revision, observationEpoch]);
  const reads = new Set(['browser_snapshot', 'browser_take_screenshot', 'browser_console_messages', 'browser_network_requests']);
  const pointer = name => /^browser_mouse_.*_xy$/.test(name) || ['browser_mouse_down', 'browser_mouse_up'].includes(name);
  const humanTools = new Set([...reads, 'browser_close', 'browser_navigate', 'browser_navigate_back', 'browser_tabs',
    'browser_press_key', 'browser_keyboard_type', 'browser_mouse_down', 'browser_mouse_up', 'browser_mouse_wheel', 'browser_file_upload', 'browser_handle_dialog', 'browser_wait_for', 'browser_resize',
    'browser_mouse_click_xy', 'browser_mouse_move_xy', 'browser_mouse_drag_xy']);
  function markChange() {
    changedAt = Date.now();
    versions.push({ at: changedAt, revision, geometryRevision, scrollRevision });
    if (versions.length > 96) versions.shift();
  }
  function geometryChanged() { revision++; geometryRevision++; markChange(); }
  function scrolled() { scrollRevision = ++revision; markChange(); cursor = undefined; }
  function pageChanged(value) {
    if (value === active) geometryChanged();
    else { revision++; markChange(); }
  }
  function policy(params, owner = 'agent') {
    if (owner !== 'agent' || mode !== 'human') return;
    if (!humanTools.has(params.name))
      throw Object.assign(new Error('Human mode: use a fresh screenshot, mouse coordinates and keyboard typing. DOM actions and code execution are disabled.'), { recovery: 'mode' });
  }
  function guard(client, params, owner = 'agent') {
    policy(params, owner);
    const args = params.arguments || {}, viewport = active.viewportSize() || size;
    const points = params.name === 'browser_mouse_drag_xy' ? [[args.startX, args.startY], [args.endX, args.endY]] : ('x' in args || 'y' in args) ? [[args.x, args.y]] : [];
    const outside = points.some(([x, y]) => !Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x >= viewport.width || y >= viewport.height);
    const targetedWheel = params.name === 'browser_mouse_wheel' && points.length > 0;
    if ((pointer(params.name) || targetedWheel) && (outside || (owner === 'agent' && observed.get(client) !== geometry(active))))
      throw Object.assign(new Error('Viewport or page changed. No input was sent. Use the fresh screenshot and its CSS pixel coordinates.'), { recovery: 'geometry' });
  }
  async function resize(width, height) {
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 320 || width > 1920 || height < 240 || height > 1200)
      throw new Error('Invalid viewport');
    const viewport = active?.viewportSize();
    if (width === size.width && height === size.height && (!viewport || (viewport.width === width && viewport.height === height))) return;
    size = { width, height }; geometryChanged(); cursor = undefined;
    if (active && !active.isClosed()) {
      // The screencast encodes at the old size: restart it after the reflow.
      await stopCast(active);
      await active.setViewportSize(size);
    }
  }
  function setMode(value) {    if (!['fast', 'human'].includes(value)) throw new Error('Invalid browser mode');
    if (mode !== value) { mode = value; geometryChanged(); cursor = undefined; }
  }
  const state = () => ({ mode, viewport: { ...size }, revision, blocked: blockState(active) });
  let nextPageId = 0;
  const pageIds = new WeakMap();
  const pageId = value => {
    if (!pageIds.has(value)) pageIds.set(value, String(++nextPageId));
    return pageIds.get(value);
  };
  const selected = new WeakMap();
  async function bounded(work, ms) {
    let timer;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error('Frame deadline exceeded'), { deadline: true })), ms);
      timer.unref?.();
    });
    const running = Promise.resolve(work);
    // The loser of the race must never surface as an unhandled rejection:
    // the daemon treats those as a fatal runtime failure.
    running.catch(() => {});
    try { return await Promise.race([running, deadline]); }
    finally { clearTimeout(timer); }
  }
  const rateLimits = new WeakMap();
  function watchPage(value) {
    if (watched.has(value)) return;
    watched.add(value);
    pageId(value);
    // Report only the status, never request bodies, codes, headers or endpoints.
    value.on('response', response => {
      if (response.status() !== 429) return;
      try {
        const req = response.request();
        if (req.frame() !== value.mainFrame() || !['xhr','fetch'].includes(req.resourceType()) ||
            new URL(response.url()).origin !== new URL(value.url()).origin) return;
        rateLimits.set(value, Date.now() + 30000);
      } catch { /* detached frame or service worker */ }
    });
    value.on('framenavigated', frame => {
      if (frame === value.mainFrame()) {
        titles.delete(value); blocked.delete(value); rateLimits.delete(value); pageChanged(value);
        if (value === active) navigationEpoch++;
      }
    });
    value.on('crash', () => { blocked.set(value, { kind: 'crash' }); pageChanged(value); });
    // Page-level transport errors are reported, never fatal.
    value.on('error', () => {});
    value.on('close', () => { titles.delete(value); blocked.delete(value); void stopCast(value); });
    value.on('dialog', dialog => {
      // The official backend owns dialog handling. Never dismiss here: keep the
      // handle for an explicit decision and report only the safe state.
      blocked.set(value, { kind: 'dialog', type: dialog.type(), id: randomBytes(16).toString('hex'), dialog });
      pageChanged(value);
    });
    value.on('dialogclosed', dialog => {
      if (blocked.get(value)?.dialog !== dialog) return;
      blocked.delete(value);
      pageChanged(value);
    });
  }
  // Only plain data may reach the frame payload: a dialog handle is native.
  const blockState = value => {
    const state = value && !value.isClosed() ? blocked.get(value) : null;
    return state ? { kind: state.kind, ...(state.type ? { type: state.type, id: state.id } : {}) } : null;
  };
  async function stopCast(value) {
    if (!value) return;
    clearTimeout(castIdle.get(value));
    castIdle.delete(value);
    castEpochs.set(value, (castEpochs.get(value) || 0) + 1);
    const cast = casts.get(value);
    if (!cast) return;
    casts.delete(value);
    await cast.session.send('Page.stopScreencast').catch(() => {});
    await cast.session.detach().catch(() => {});
  }
  function observedNow(value) {
    clearTimeout(castIdle.get(value));
    // Polling a different tab must not keep this tab encoding in the background.
    const timer = setTimeout(() => void stopCast(value).catch(() => {}), castIdleMs);
    castIdle.set(value, timer);
    timer.unref?.();
  }
  /** Start (or reuse) the screencast of one page at the current size. Failure
   * is not fatal: frame() falls back to a screenshot. */
  async function cast(value, size) {
    const existing = casts.get(value);
    if (existing && existing.width === size.width && existing.height === size.height) return existing;
    if (existing) await stopCast(value);
    const epoch = castEpochs.get(value);
    let session;
    try {
      session = await value.context().newCDPSession(value);
      // A CDP session emits 'error' when the browser dies; an EventEmitter
      // 'error' without a listener is fatal for the whole daemon.
      session.on('error', () => {});
      // Chromium on macOS may subtract its (invisible) toolbar from the
      // compositor surface. CSS screenshots are then full height but the
      // screencast is cropped, destroying 1:1 pointer coordinates.
      if (castEpochs.get(value) !== epoch) { await session.detach(); return; }
      const viewport = value.viewportSize();
      if (viewport?.width === size.width && viewport.height === size.height)
        await session.send('Emulation.setVisibleSize', size).catch(() => {});
      const record = { session, width: size.width, height: size.height, paint: undefined };
      let painted;
      const firstPaint = new Promise(resolve => { painted = resolve; });
      session.on('Page.screencastFrame', event => {
        if (!event || typeof event.data !== 'string') return;
        // The timestamp belongs to Chromium's paint, which can be delivered
        // after another wheel action arrives. Keep intermediate scroll pixels
        // with their original revision so they cannot authorize coordinates.
        const at = event.metadata?.timestamp ? event.metadata.timestamp * 1000 : Date.now();
        const version = versions.findLast(entry => entry.at <= at);
        const { deviceWidth, deviceHeight } = event.metadata ?? {};
        if ((deviceWidth && deviceHeight && (deviceWidth !== size.width || deviceHeight !== size.height)) ||
            ((deviceWidth || event.data.startsWith('/9j/')) && !matchesBitmap(event.data, size.width, size.height))) {
          record.paint = undefined; // fall back to a CSS screenshot, never stretch a crop
        } else if (castEpochs.get(value) === epoch && version && (!record.paint || at >= record.paint.at)) {
          record.sample = undefined;
          record.paint = { ...version, at, image: event.data, url: value.url() };
          painted();
        }
        void session.send('Page.screencastFrameAck', { sessionId: event.sessionId }).catch(() => {});
      });
      await session.send('Page.startScreencast', { format: 'jpeg', quality: 65,
        maxWidth: size.width, maxHeight: size.height, everyNthFrame: 1 });
      if (value.isClosed() || castEpochs.get(value) !== epoch) { await session.detach().catch(() => {}); return; }
      casts.set(value, record);
      // The first screenshot immediately after a resize can still be the
      // old (or blank) surface. Wait briefly for the compositor, not a fixed sleep.
      if (castEpochs.has(value)) await bounded(firstPaint, Math.min(150, castIdleMs / 4)).catch(() => {});
      return record;
    } catch { await session?.detach().catch(() => {}); }
  }
  function startCast(value, size) {
    if (castStarts.has(value)) return castStarts.get(value);
    const start = cast(value, size).finally(() => castStarts.delete(value));
    castStarts.set(value, start);
    return start;
  }
  /** Title of one page, cached and bounded: an unresponsive renderer never
   * blocks the frame for longer than TITLE_TIMEOUT_MS. */
  async function titleOf(value) {
    const cached = titles.get(value);
    const now = Date.now();
    if (cached && now - cached.at < TITLE_TTL_MS) return cached.title;
    const title = await bounded(value.title(), TITLE_TIMEOUT_MS)
      .then(text => (typeof text === 'string' ? text : ''))
      .catch(() => cached?.title ?? '');
    titles.set(value, { title, at: Date.now() });
    return title;
  }
  async function page() {
    const context = await getContext();
    if (attached !== context) {
      attached = context;
      context.on('page', value => {
        if (attached === context) { active = value; watchPage(value); geometryChanged(); }
      });
    }
    if (!active || active.isClosed()) active = context.pages().at(-1) || await context.newPage();
    watchPage(active);
    if (JSON.stringify(active.viewportSize()) !== JSON.stringify(size)) { geometryChanged(); cursor = undefined; await active.setViewportSize(size); }
    return active;
  }
  const handling = new WeakMap();
  async function before(client, params, owner = 'agent', signal) {
    signal?.throwIfAborted();
    const current = await page();
    signal?.throwIfAborted();
    guard(client, params, owner);
    if (!reads.has(params.name) && !['browser_mouse_move_xy', 'browser_mouse_down', 'browser_wait_for'].includes(params.name) && !(params.name === 'browser_tabs' && params.arguments?.action === 'list')) {
      if (owner === 'agent') geometryChanged();
      else {
        observationEpoch++;
        // A manual wheel changes every screen coordinate. Invalidate old
        // panel frames as well as agent observations, without invalidating
        // each character of an otherwise continuous manual typing burst.
        // Legacy MCP wheel callers expect an immediately revalidated snapshot.
        // Only the panel's desktop/wheel participates in the paint grace period.
        if (params.name === 'browser_mouse_wheel') { geometryChanged(); cursor = undefined; }
      }
    }
    const wheelGeometry = params.name === 'browser_mouse_wheel' ? geometry(current) : undefined;
    if (selected.get(client) !== current) {
      // The official backend's tab list is initially empty until its first
      // context-using call. A read-only snapshot attaches it to our context.
      if (!selected.has(client)) {
        const initialized = await client.callTool({ name: 'browser_snapshot', arguments: {} }, undefined, { signal, timeout: 10000 });
        if (initialized.isError) throw new Error('Could not attach browser context');
      }
      signal?.throwIfAborted();
      const index = current.context().pages().indexOf(current);
      const result = await client.callTool({ name: 'browser_tabs', arguments: { action: 'select', index } }, undefined, { signal, timeout: 10000 });
      if (result.isError) throw new Error('Could not synchronize browser tab');
      signal?.throwIfAborted();
      selected.set(client, current);
    }
    if (params.name === 'browser_take_screenshot') screenshotStarts.set(client, geometry(current));
    if (params.name === 'browser_handle_dialog') handling.set(client, blocked.get(current));
    busy = true;
    const args = params.arguments || {};
    let point;
    if (Number.isFinite(args.x) && Number.isFinite(args.y)) point = { x: args.x, y: args.y };
    else if (typeof args.target === 'string' && /^[a-zA-Z0-9]+$/.test(args.target)) {
      const box = await current.locator(`aria-ref=${args.target}`).boundingBox({ timeout: 500 }).catch(() => null);
      if (box) point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    }
    if (point) cursor = { ...point, owner, action: params.name, at: Date.now() };
    if (point && wheelGeometry) {
      const {deltaX=0,deltaY=0}=args;
      if (![deltaX,deltaY].every(n=>Number.isFinite(n) && Math.abs(n)<=2000)) throw new Error('Invalid wheel');
      const check = () => {
        signal?.throwIfAborted();
        if (current !== active || current.isClosed() || geometry(current) !== wheelGeometry)
          throw Object.assign(new Error('Page changed before scroll'), { recovery:'geometry' });
      };
      check();
      await current.mouse.move(point.x,point.y);
      check();
    }
  }
  async function after(client, params, result) {
    busy = false;
    // The owner (or the agent through the official tool) dismissed a dialog:
    // the page is answerable again, so the projection may stop reporting it.
    if (params.name === 'browser_handle_dialog' && active && !active.isClosed()) {
      const pending = blocked.get(active);
      if (!result?.isError && (!handling.has(client) || handling.get(client) === pending))
        blocked.delete(active);
      handling.delete(client);
    }
    const context = await getContext();
    const pages = context.pages();
    const text = result?.content?.filter(block => block.type === 'text').map(block => block.text).join('\n') || '';
    const url = text.match(/^- Page URL: (.+)$/m)?.[1];
    const previous = active;
    if (params.name === 'browser_tabs' && params.arguments?.action === 'select') active = pages[params.arguments.index];
    else if (url) active = pages.find(value => value.url() === url) || active;
    if (active !== previous) geometryChanged();
    if (active && !active.isClosed()) {
      selected.set(client, active);
      // Coordinates are meaningful only after observing the current viewport.
      if (params.name === 'browser_take_screenshot' && !result?.isError && !params.arguments?.fullPage && !params.arguments?.target && params.arguments?.scale === 'css' && screenshotStarts.get(client) === geometry(active)) observed.set(client, geometry(active));
      if (params.name === 'browser_resize') { size = active.viewportSize() || size; cursor = undefined; }
    }
  }
  const lastFrames = new WeakMap();
  const recentFrames = new WeakMap();
  function rememberFrame(page, frame) {
    const recent = (recentFrames.get(page) ?? []).filter(item => item.frame.imageKey !== frame.imageKey && Date.now() - item.at <= 1500);
    recent.push({ frame, at: Date.now() });
    recentFrames.set(page, recent.slice(-4));
  }
  const samePointerPixels = pointerPixelProof();
  const framePaints = new WeakMap();
  const pixels = new WeakMap();
  function keyFor(page, image, size) {
    const old = pixels.get(page);
    if (old?.image === image && old.width === size.width && old.height === size.height) return old.key;
    const key = randomBytes(16).toString('hex');
    pixels.set(page, { ...size, image, key });
    return key;
  }
  async function frame(context, observedPageId) {
    if (!context) return { browserOpen: false, tabs: [], busy: false, mode, blocked: null };
    const pages = context.pages();
    if (!active || active.isClosed() || !pages.includes(active)) active = pages.at(-1);
    if (!active) return { browserOpen: true, tabs: [], busy, mode, blocked: null };
    const agentPage = active;
    const current = (observedPageId && pages.find(value => pageId(value) === observedPageId)) || active;
    watchPage(current);
    const viewport = current.viewportSize() || { width: 1280, height: 800 };
    const size = { width: Math.min(viewport.width, 1920), height: Math.min(viewport.height, 1200) };
    const capturedRevision = revision, capturedGeometry = geometryRevision, capturedScroll = scrollRevision, capturedUrl = current.url();
    const lastFrame = lastFrames.get(current);
    const retained = reason => ({ ...lastFrame, stale: true, staleReason: reason, busy, mode, blocked: blockState(current),
      cursor: lastFrame.cursor && Date.now() - lastFrame.cursor.at < 8000 ? lastFrame.cursor : null });
    // JS dialogs suspend the renderer. Do not wait for title, pixels or a
    // resize to expose the decision, including on a newly opened popup.
    if (blocked.get(current)?.kind === 'dialog') {
      const same = lastFrame?.url === capturedUrl && lastFrame.width === size.width && lastFrame.height === size.height;
      const dialog = blocked.get(current).dialog;
      const message = dialog.type() === 'beforeunload' ? '' : dialog.message?.().slice(0,1500);
      return { ...(same ? lastFrame : {}), ...size, browserOpen:true, busy, mode, pageId:pageId(current),
        url:capturedUrl, revision, geometryRevision, scrollRevision, stale:true, staleReason:'dialog',
        blocked:{...blockState(current), ...(message ? {message} : {})}, tabs:pages.map((p,index)=>({index,id:pageId(p),url:p.url(),title:titles.get(p)?.title ?? '',active:p===agentPage})) };
    }
    observedNow(current);
    // Never race a cold CSS screenshot against compositor resizing. Only
    // the first capture at a new size waits for the bounded setup.
    const existing = casts.get(current);
    if (current.context?.()?.newCDPSession && (!existing || existing.width !== size.width || existing.height !== size.height))
      await bounded(startCast(current, size), 600).catch(() => {});
    const warm = casts.get(current);
    const matchingCast = warm && warm.width === size.width && warm.height === size.height;
    const paint = matchingCast ? warm.paint : undefined;
    const streaming = paint?.revision === capturedRevision && paint.url === capturedUrl &&
      Date.now() - paint.at < PAINT_PROBE_MS ? paint : undefined;
    const waiting = !streaming && matchingCast && paint && lastFrame?.geometryRevision === capturedGeometry
      && lastFrame.url === capturedUrl && paint.scrollRevision !== capturedScroll && Date.now() - changedAt < CAST_PAINT_GRACE_MS;
    const intermediate = waiting && paint?.geometryRevision === capturedGeometry && paint.url === capturedUrl ? paint : undefined;
    const source = streaming || intermediate;
    // An attached CDP session is not evidence of a delivered paint. Without
    // one, keep sampling real viewport pixels, not our own last screenshot.
    const sample = matchingCast && warm.sample;
    const verified = paint && sample?.paint === paint && sample.revision === capturedRevision &&
      sample.url === capturedUrl && Date.now() - sample.at < PAINT_PROBE_MS ? sample : undefined;
    const capture = (async () => {
      // A cached screencast frame from a browser that has died would look fresh
      // forever. A lost connection is a failed capture, so the panel shows the
      // honest "last frame" state instead of a frozen picture.
      let lost = false;
      try { const handle = context.browser?.(); if (handle) lost = handle.isConnected?.() === false; } catch { lost = true; }
      if (lost) throw new Error('Browser connection lost');
      if (waiting && lastFrame && !source && !verified) return retained('paint');
      // A screencast frame is the page's own pixels; only ask for a screenshot
      // when the stream has not delivered anything yet.
      const image = source?.image || verified?.image
        || (await current.screenshot({ type: 'jpeg', quality: 65, timeout: 1000, scale: 'css', clip: { x: 0, y: 0, ...size } })).toString('base64');
      if (!source && !verified && image.startsWith('/9j/') && !matchesBitmap(image, size.width, size.height))
        throw Object.assign(new Error('Viewport bitmap changed during capture'), { frameChanged: true });
      const tabs = await Promise.all(pages.map(async (value, index) => ({ index, id: pageId(value), url: value.url(), title: await titleOf(value), active: value === agentPage })));
      const id = pageId(current);
      // The projected title belongs to the observed page, not only to the agent page.
      const title = tabs.find(value => value.id === id)?.title ?? await titleOf(current);
      // Typing can supersede a fallback screenshot while it is encoding. This
      // isn't a transport failure: keep the last visible frame marked stale
      // until the next paint. Geometry, scroll and navigation still fail closed.
      if (!source && capturedRevision !== revision && capturedGeometry === geometryRevision && capturedScroll === scrollRevision &&
          active === agentPage && !current.isClosed() && capturedUrl === current.url() && lastFrame?.url === capturedUrl &&
          lastFrame.geometryRevision === capturedGeometry && lastFrame.scrollRevision === capturedScroll)
        return retained('paint');
      if (capturedGeometry !== geometryRevision || (!source && capturedRevision !== revision) || capturedUrl !== current.url() || active !== agentPage || current.isClosed())
        throw Object.assign(new Error('Frame changed during capture'), { frameChanged: true });
      const paintedRevision = source?.revision ?? capturedRevision;
      const result = { browserOpen: true, mode, tabs, url: capturedUrl, title,
        pageId: pageId(current), revision: paintedRevision, geometryRevision: capturedGeometry,
        scrollRevision: source?.scrollRevision ?? capturedScroll,
        width: size.width, height: size.height, image, imageKey: keyFor(current, image, size), busy,
        ...(paintedRevision === revision ? {} : { stale: true, staleReason: 'paint' }),
        blocked: blockState(current),
        ...(rateLimits.get(current) > Date.now() ? { rateLimited: true } : {}),
        cursor: current === agentPage && cursor && Date.now() - cursor.at < 8000 ? cursor : null };
      if (source) framePaints.set(result, true);
      // A successful probe supersedes only this exact silent paint. A new
      // compositor frame wins immediately, also during a slow screenshot.
      if (!source && !verified && paint && warm.paint === paint && capturedRevision === revision)
        warm.sample = { paint, revision, url: capturedUrl, at: Date.now(), image };
      return result;
    })();
    try {
      const fresh = await bounded(capture, FRAME_BUDGET_MS);
      if (!fresh.stale) { lastFrames.set(current, fresh); rememberFrame(current, fresh); }
      return fresh;
    } catch (error) {
      if (error.frameChanged && !error.deadline) throw error;
      // A slow or wedged renderer must not blank the projection: keep the last
      // painted frame, mark it stale and let the daemon retry on its own cadence.
      if (!lastFrame) throw error;
      return retained(error.deadline ? 'deadline' : 'capture');
    }
  }
  // A WebGL surface can repaint every vsync. Only a live drag (never a
  // click) may use a confirmed Chromium canvas hit instead of frozen RGB.
  async function canvasHit(current, x, y) {
    const cdp = casts.get(current)?.session;
    if (!cdp) return;
    try {
      const { backendNodeId } = await cdp.send('DOM.getNodeForLocation', { x: Math.floor(x), y: Math.floor(y) });
      const { node } = await cdp.send('DOM.describeNode', { backendNodeId });
      if (node.nodeName === 'CANVAS') return backendNodeId;
    } catch { /* fail closed, use the normal pixel proof */ }
  }
  async function assertPointerPaint(args, method) {
    const expected = args.expected;
    if (expected?.imageKey === undefined) return;
    const current = active;
    const last = lastFrames.get(current);
    const recent = recentFrames.get(current)?.find(item => item.frame.imageKey === expected.imageKey && Date.now() - item.at <= 1500);
    const seen = last?.imageKey === expected.imageKey ? last : recent?.frame;
    const changed = () => Object.assign(new Error('Изображение под указателем изменилось. Повторите действие по свежему кадру.'), {code:'STALE_POINTER_PAINT'});
    if (!seen || seen.geometryRevision !== geometryRevision || seen.scrollRevision !== scrollRevision) throw changed();
    const latest = casts.get(current)?.paint;
    if (method === 'desktop/drag' && args.phase === 'start' && recent && Date.now() - recent.at < 400 &&
        framePaints.has(seen) && latest?.revision === revision && latest.url === current.url()) {
      const canvas = await canvasHit(current, args.x, args.y);
      if (canvas && canvas === await canvasHit(current, args.endX, args.endY) && Date.now() - recent.at < 400) {
        assertCurrent(expected, method);
        return canvas;
      }
    }
    let image;
    if (framePaints.has(seen) && latest?.revision === revision && latest.url === current.url() && Date.now() - latest.at < 1500) image = latest.image;
    else {
      const { width, height } = seen;
      image = (await current.screenshot({ type: 'jpeg', quality: 65, timeout: 1000, scale: 'css', clip: { x: 0, y: 0, width, height } })).toString('base64');
    }
    // A caret or animation elsewhere must not block a checkbox or selection.
    // Geometry and the full pointer region still have to match exactly.
    if (image !== seen.image && !await samePointerPixels(seen.image, image, seen, args, method)) {
      // A stalled cast cannot repair a rejected pointer by showing the same
      // bitmap indefinitely. Refresh pixels only; never replay the input.
      const cast = casts.get(current);
      if (cast && cast.paint === latest) cast.paint = undefined;
      throw changed();
    }
    if (framePaints.has(seen) && image === latest?.image && casts.get(current)?.paint?.image !== image) throw changed();
    assertCurrent(expected, method);
  }
  function assertChrome(expected, tabs) {
    if (busy) throw new Error('Browser is busy; no input sent');
    if (tabs?.action === 'new') return;
    if (tabs?.action === 'select' || tabs?.action === 'close') {
      const target = active?.context().pages()[tabs.index];
      if (!target || expected?.tabId !== pageId(target)) throw new Error('Tab changed; no input sent');
      return;
    }
    if (!active || active.isClosed() || expected?.pageId !== pageId(active) || expected.url !== active.url())
      throw new Error('Page changed; inspect a fresh frame before manual input');
  }
  function assertCurrent(expected, method) {
    const current = expected?.geometryRevision === undefined ? expected?.revision === revision
      : expected.geometryRevision === geometryRevision && (['desktop/wheel', 'desktop/type', 'desktop/key', 'desktop/copy'].includes(method) || expected.scrollRevision === scrollRevision);
    if (busy || !active || active.isClosed() || !expected || expected.pageId !== pageId(active)
        || expected.url !== active.url() || !current
        || (expected.width !== undefined && (expected.width !== active.viewportSize()?.width || expected.height !== active.viewportSize()?.height)))
      throw new Error('Page changed; inspect a fresh frame before manual input');
  }
  // Trusted desktop input does not need the agent's accessibility snapshot.
  // The daemon still validates chat/frame and serializes this with agent actions.
  function inputChangedPaint(current) {
    const cast = casts.get(current);
    if (cast) cast.paint = undefined;
    revision++; markChange();
  }
  let held;
  async function releaseDrag() {
    const drag = held;
    if (!drag) return;
    held = undefined;
    clearTimeout(drag.timer);
    if (!drag.page.isClosed()) {
      await drag.page.mouse.up({ button: drag.button });
      if (active === drag.page) inputChangedPaint(drag.page);
    }
  }
  async function liveDrag(current, args) {
    const { phase, gesture, button, expected, x, y, endX, endY } = args;
    if (!Number.isSafeInteger(gesture) || !expected?.imageKey || !['left','middle','right'].includes(button))
      throw new Error('Invalid drag');
    if (phase === 'start') {
      await releaseDrag();
      const canvas = await assertPointerPaint(args, 'desktop/drag');
      await current.mouse.move(x, y);
      if (canvas && await canvasHit(current, x, y) !== canvas) throw new Error('Область вращения изменилась.');
      assertCurrent(expected, 'desktop/drag');
      observationEpoch++;
      await current.mouse.down({ button });
      cursor = undefined;
      held = { page: current, gesture, button, imageKey: expected.imageKey };
    } else if (!['move','end','cancel'].includes(phase) || !held || held.page !== current || held.gesture !== gesture ||
        held.button !== button || held.imageKey !== expected.imageKey) throw new Error('Перетаскивание уже завершено.');
    clearTimeout(held.timer);
    try {
      if (phase !== 'cancel') await current.mouse.move(endX, endY);
      if (phase === 'end' || phase === 'cancel') await releaseDrag();
      else {
        // Lost capture, hidden panel or abandoned IPC must never leave a button down.
        const drag = held;
        drag.timer = setTimeout(() => { if (held === drag) void releaseDrag().catch(() => {}); }, 5000);
        drag.timer.unref?.();
      }
      return { applied: true };
    } catch (error) { await releaseDrag(); throw error; }
  }
  async function decideDialog(args) {
    const current = active, pending = blocked.get(current), target = args.expected;
    if (!pending?.dialog || pending.deciding || current.isClosed() || target?.pageId !== pageId(current) ||
        target.url !== current.url() || target.dialogId !== pending.id || typeof args.accept !== 'boolean')
      throw new Error('Dialog changed; no decision sent');
    pending.deciding = true;
    observationEpoch++;
    try {
      if (args.accept) await pending.dialog.accept(typeof args.promptText === 'string' ? args.promptText.slice(0,1024) : undefined);
      else await pending.dialog.dismiss();
      if (blocked.get(current) === pending) { blocked.delete(current); pageChanged(current); }
      return { applied:true, stayed:pending.type === 'beforeunload' && !args.accept };
    } finally { pending.deciding = false; }
  }
  async function manual(method, args) {
    if (method === 'desktop/dialog') return decideDialog(args);
    const current = await page();
    const point = (x, y) => {
      const size = current.viewportSize();
      if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x >= size.width || y >= size.height) throw new Error('Invalid pointer coordinates');
    };
    if (method === 'desktop/click' || method === 'desktop/drag') {
      point(args.x, args.y);
      if (method === 'desktop/drag') point(args.endX, args.endY);
      assertCurrent(args.expected, method);
      if (method === 'desktop/drag' && args.phase) return liveDrag(current, args);
      await assertPointerPaint(args, method);
      observationEpoch++;
      cursor = { x: args.x, y: args.y, owner: 'user', action: method, at: Date.now() };
      if (method === 'desktop/click') await current.mouse.click(args.x, args.y);
      else {
        await current.mouse.move(args.x, args.y);
        await current.mouse.down();
        try { await current.mouse.move(args.endX, args.endY, { steps: 12 }); }
        finally { await current.mouse.up(); }
        cursor = { ...cursor, x: args.endX, y: args.endY };
      }
      // The page may close a modal without navigating. Discard pre-input
      // paint, including captures that were still in flight during dispatch.
      inputChangedPaint(current);
    } else if (method === 'desktop/wheel') {
      const dx = args.dx === undefined ? 0 : args.dx;
      if (![dx, args.dy].every(n => Number.isFinite(n) && Math.abs(n) <= 2000)) throw new Error('Invalid wheel');
      if (args.x !== undefined || args.y !== undefined) {
        point(args.x, args.y);
        assertCurrent(args.expected, method);
        await current.mouse.move(args.x, args.y);
        assertCurrent(args.expected, method);
      }
      observationEpoch++; scrolled();
      await current.mouse.wheel(dx, args.dy);
      return { applied: true, revision, scrollRevision };
    } else if (method === 'desktop/key') {
      if (!['Enter','Tab','Backspace','Delete','Escape','ArrowLeft','ArrowRight','ArrowUp','ArrowDown','Home','End','PageUp','PageDown','ControlOrMeta+a'].includes(args.key)) throw new Error('Invalid key');
      observationEpoch++;
      await current.keyboard.press(args.key);
      inputChangedPaint(current);
    } else if (method === 'desktop/type') {
      if (typeof args.text !== 'string' || Buffer.byteLength(args.text) > 16384) throw new Error('Invalid text');
      observationEpoch++;
      await current.keyboard.insertText(args.text);
      inputChangedPaint(current);
      return { typed: true };
    } else if (method === 'desktop/copy') {
      const text = await current.evaluate(() => {
        const element = document.activeElement;
        if (element instanceof HTMLInputElement && element.type === 'password') return '';
        if (element instanceof HTMLTextAreaElement || element instanceof HTMLInputElement) {
          return element.value.slice(element.selectionStart ?? 0, element.selectionEnd ?? 0).slice(0, 1048576);
        }
        return (window.getSelection()?.toString() || '').slice(0, 1048576);
      });
      return { text };
    } else throw new Error('Invalid desktop input');
    return { applied: true };
  }
  async function identity() { const current = await page(); return JSON.stringify([pageId(current), current.url(), current.viewportSize(), mode, interruptionEpoch, observationEpoch, navigationEpoch]); }
  return { manual, releaseDrag, identity, interrupt: (invalidate = true) => { interruptionEpoch++; if (invalidate) observationEpoch++; }, page, before, after, frame, assertCurrent, assertChrome, resize, setMode, state, policy, changed: () => { observationEpoch++; }, failed: () => { busy = false; } };
}
