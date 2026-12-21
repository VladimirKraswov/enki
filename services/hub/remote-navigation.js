/* Mobile navigation only. Session identity stays device-scoped; a gesture never submits work. */
export class RecentSessions {
  constructor(storage) { this.storage = storage; this.device = null; this.ids = []; }
  setDevice(device) {
    if (this.device === device) return;
    this.device = device;
    try { const ids = JSON.parse(this.storage.getItem('enki.remote.recent.' + device) || '[]'); this.ids = Array.isArray(ids) ? ids.filter(id => typeof id === 'string').slice(0, 6) : []; }
    catch { this.ids = []; }
  }
  visit(id, swipe = false) {
    if (!id || swipe) return;
    this.ids = [id, ...this.ids.filter(value => value !== id)].slice(0, 6);
    try { this.storage.setItem('enki.remote.recent.' + this.device, JSON.stringify(this.ids)); } catch { /* memory navigation still works */ }
  }
  list(sessions, current) {
    const byId = new Map(sessions.map(session => [session.id, session]));
    const fallback = [...sessions].sort((a,b) => (b.time?.updated || 0) - (a.time?.updated || 0));
    const ids = [...new Set([...this.ids, ...fallback.map(session => session.id)])].filter(id => byId.has(id)).slice(0, 6);
    if (current && byId.has(current) && !ids.includes(current)) ids[ids.length < 6 ? ids.length : 5] = current;
    return ids.map(id => byId.get(id));
  }
}
export function bindDrawers(pairs) {
  for (const [trigger, drawer] of pairs) {
    drawer.addEventListener('close', () => trigger.setAttribute('aria-expanded', 'false'));
    drawer.addEventListener('click', event => {
      if (event.target !== drawer) return;
      const box = drawer.getBoundingClientRect();
      if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) drawer.close();
    });
  }
  return drawer => {
    for (const [trigger, other] of pairs) {
      if (other !== drawer && other.open) other.close();
      if (other === drawer) { drawer.showModal(); trigger.setAttribute('aria-expanded', 'true'); }
    }
  };
}
export class SwipeNavigation {
  constructor({ viewport, content, neighbor, getSessions, getCurrent, select, blocked }) {
    Object.assign(this, { viewport, content, neighbor, getSessions, getCurrent, select, blocked });
    this.frames = new Map(); this.gesture = null; this.settling = false;
    viewport.addEventListener('pointerdown', event => this.start(event));
    viewport.addEventListener('pointermove', event => this.move(event), { passive: false });
    viewport.addEventListener('pointerup', event => this.end(event));
    viewport.addEventListener('pointercancel', () => this.cancel());
    window.addEventListener('resize', () => this.cancel());
    document.addEventListener('visibilitychange', () => { if (document.hidden) this.cancel(); });
  }
  remember() {
    const identity = this.getCurrent(); if (!identity?.session) return;
    // A visual snapshot, never an authority for commands, status or questions.
    const copy = this.content.querySelector('#messages').cloneNode(true);
    copy.removeAttribute('id'); copy.querySelectorAll('[id]').forEach(node => node.removeAttribute('id'));
    copy.querySelectorAll('button,input,textarea,select').forEach(node => node.remove());
    this.frames.set(identity.device + '/' + identity.session, { node: copy, top: this.content.querySelector('#messages').scrollTop });
    while (this.frames.size > 6) this.frames.delete(this.frames.keys().next().value);
  }
  start(event) {
    if (event.pointerType !== 'touch' || !event.isPrimary || this.settling || this.blocked() || document.querySelector('dialog[open]')) return;
    if (event.target.closest('a,button,input,textarea,select,summary,pre,code,table,.md-table-scroll,.work,.progress-details') || !window.getSelection()?.isCollapsed) return;
    const box = this.viewport.getBoundingClientRect();
    // Leave OS back/forward edge gestures alone.
    if (event.clientX - box.left < 24 || box.right - event.clientX < 24) return;
    this.gesture = { id:event.pointerId, x:event.clientX, y:event.clientY, dx:0, locked:false, identity:this.getCurrent(), sessions:this.getSessions() };
  }
  move(event) {
    const g = this.gesture; if (!g || event.pointerId !== g.id) return;
    const dx = event.clientX - g.x, dy = event.clientY - g.y;
    if (!g.locked) {
      if (Math.abs(dy) > 10 && Math.abs(dy) > Math.abs(dx)) { this.gesture = null; return; }
      if (Math.abs(dx) < 12 || Math.abs(dx) < Math.abs(dy) * 1.4) return;
      g.locked = true; this.viewport.setPointerCapture(event.pointerId); this.remember();
    }
    event.preventDefault();
    const index = g.sessions.findIndex(session => session.id === g.identity.session);
    const target = g.sessions[index + (dx < 0 ? 1 : -1)];
    const width = this.viewport.clientWidth;
    g.dx = target ? Math.max(-width, Math.min(width, dx)) : dx * .15; g.target = target;
    this.content.style.transform = `translateX(${g.dx}px)`;
    this.neighbor.hidden = !target;
    if (target && this.neighbor.dataset.session !== target.id) {
      this.neighbor.dataset.session = target.id; this.neighbor.replaceChildren();
      const title = document.createElement('div'); title.className = 'swipe-title'; title.textContent = target.title || 'Чат'; this.neighbor.append(title);
      const frame = this.frames.get(g.identity.device + '/' + target.id);
      if (frame) { const copy = frame.node.cloneNode(true); this.neighbor.append(copy); copy.scrollTop = frame.top; }
      else { const note = document.createElement('p'); note.className = 'swipe-note'; note.textContent = 'Отпустите, чтобы открыть переписку'; this.neighbor.append(note); }
    }
    this.neighbor.style.transform = `translateX(${g.dx + (dx < 0 ? width : -width)}px)`;
  }
  end(event) {
    const g = this.gesture; if (!g || event.pointerId !== g.id) return;
    if (!g.locked) { this.gesture = null; return; }
    const current = this.getCurrent();
    const commit = current.device === g.identity.device && current.session === g.identity.session && g.target && Math.abs(g.dx) > Math.min(100, this.viewport.clientWidth * .24);
    const distance = commit ? Math.sign(g.dx) * this.viewport.clientWidth : 0;
    this.settling = true;
    const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
    this.content.style.transition = this.neighbor.style.transition = reduced ? 'none' : 'transform 200ms cubic-bezier(.2,.7,.2,1)';
    this.content.style.transform = `translateX(${distance}px)`;
    this.neighbor.style.transform = `translateX(${distance + (g.dx < 0 ? this.viewport.clientWidth : -this.viewport.clientWidth)}px)`;
    this.gesture = null;
    this.timer = setTimeout(() => { this.reset(); if (commit) void this.select(g.target.id, { swipe:true }); }, reduced ? 0 : 210);
  }
  reset() {
    this.content.style.transform = ''; this.content.style.transition = '';
    this.neighbor.hidden = true; this.neighbor.style.transform = ''; this.neighbor.style.transition = ''; this.neighbor.replaceChildren(); delete this.neighbor.dataset.session;
    this.gesture = null; this.settling = false;
  }
  cancel() { clearTimeout(this.timer); this.reset(); }
}
