/* Enki Remote — mobile-first LAN client. All model/chat content is text, never HTML. */
import { RemoteSynchronizer } from '/remote-sync.js';
'use strict';

const $ = id => document.getElementById(id);
const state = {
  devices: [], deviceId: null, sessionId: null, overview: null, detail: null,
  signatures: {}, openTools: new Set(), busy: new Set(), connected: false,
  sessionFilter: 'all', recorder: null, chunks: [], recordingTimer: null, toastTimer: null,
  selection: 0, syncing: false, syncAgain: false, syncTimer: null, installError: '',
  revision: 0, detailRevision: null, detailStale: false, longPoll: false, knownActive: new Set(),
};

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
function button(label, action, primary = false) {
  const node = el('button', primary ? 'primary' : 'secondary', label);
  node.type = 'button'; node.addEventListener('click', action); return node;
}
function toast(message, error = false) {
  const node = $('toast'); node.textContent = message;
  node.className = error ? 'show error' : 'show';
  clearTimeout(state.toastTimer); state.toastTimer = setTimeout(() => node.className = '', 4500);
}
async function api(path, body, signal) {
  const response = await fetch('/api/remote/' + path, body === undefined ? { signal } : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal,
  });
  const value = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(value.error || `HTTP ${response.status}`);
  return value;
}
function setConnection(connected, label) {
  state.connected = connected;
  const node = $('connection');
  const online = connected && !!currentDevice()?.online;
  const description = !connected ? label : online ? 'Компьютер на связи' : 'Нет связи с компьютером';
  node.classList.toggle('online', online); node.setAttribute('aria-label', 'Выбрать Enki: ' + description); node.title = 'Выбрать Enki · ' + description;
  renderAvailability(); renderFreshness();
  if (!connected) { renderHeader(); renderActivity(); }
}
function renderAvailability() {
  const available = state.connected && !!currentDevice()?.online;
  const indicator = $('connection');
  const description = available ? 'Компьютер на связи' : state.connected ? 'Нет связи с компьютером' : 'Нет связи с Hub';
  indicator.classList.toggle('online', available); indicator.setAttribute('aria-label', 'Выбрать Enki: ' + description); indicator.title = 'Выбрать Enki · ' + description;
  $('new-nav').disabled = !state.connected || !state.devices.some(device => device.online && device.overview?.projects?.length);
  for (const control of $('composer').querySelectorAll('button:not(#dictate),select')) control.disabled = !available;
}
const draftKey = (device, session) => 'enki.remote.draft.v2.' + JSON.stringify([device, session]);
function currentDevice() { return state.devices.find(device => device.id === state.deviceId); }
function currentSession() { return state.overview?.sessions?.find(session => session.id === state.sessionId); }
function statusFor(id) { return state.overview?.statuses?.[id]?.type || 'idle'; }
function statusLabel(status) {
  return ({ idle: 'Нет активной задачи', busy: 'Работает', retry: 'Повтор подключения', waiting: 'Ждёт ответа' })[status] || status;
}
function attention(sessionID) {
  return (state.overview?.questions || []).some(q => q.sessionID === sessionID)
    || (state.overview?.permissions || []).some(p => p.sessionID === sessionID);
}
function formatTime(value) {
  if (!value) return '';
  return new Date(value).toLocaleString('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

/** Only configured, connected providers. Explicitly unavailable models remain hidden;
 * unknown access is selectable but labelled, not represented as confirmed availability. */
function availableModels(overview = state.overview) {
  const connected = new Set(overview?.providers?.connected || []);
  const result = [];
  for (const provider of overview?.providers?.all || []) {
    if (provider.auth?.configured === false || (connected.size && !connected.has(provider.id))) continue;
    for (const [id, model] of Object.entries(provider.models || {})) {
      if (model.access?.state && !['available', 'unknown'].includes(model.access.state)) continue;
      result.push({ providerID: provider.id, modelID: id, providerName: provider.name || provider.id,
        name: model.name || id, access: model.access?.state || null, context: model.limit?.context || 0 });
    }
  }
  return result;
}
function fillModels(select, overview, selected) {
  const old = selected || select.value;
  const models = availableModels(overview);
  const signature = JSON.stringify([models.map(m => [m.providerID, m.modelID, m.name, m.context, m.access]), old]);
  if (select.dataset.signature === signature) return;
  select.dataset.signature = signature; select.replaceChildren();
  for (const model of models) {
    const option = el('option', '', model.name + (model.context > 0 ? ` · ${Math.round(model.context / 1024)}K` : '') + (model.access === 'unknown' ? ' · доступность не проверена' : ''));
    option.value = model.providerID + '\n' + model.modelID; select.append(option);
  }
  if (old && [...select.options].some(option => option.value === old)) select.value = old;
  if (!models.length) { const option = el('option', '', 'Нет доступных моделей'); option.value = ''; select.append(option); }
}
function selectModel(select = $('model')) {
  if (!select.value) return null;
  const [providerID, ...rest] = select.value.split('\n');
  return { providerID, modelID: rest.join('\n') };
}

async function loadOverview(signal) {
  const selection = state.selection;
  try {
    const params = state.deviceId && state.revision ? `?device=${encodeURIComponent(state.deviceId)}&since=${state.revision}` : '';
    const data = await api('overview' + params, undefined, signal);
    if (signal?.aborted || selection !== state.selection) return;
    state.longPoll = !!data.waited;
    // Keep named devices and devices seen online this visit even if they disconnect.
    // Old unnamed offline registrations stay hidden without deleting their data.
    for (const device of data.devices) if (device.online) state.knownActive.add(device.id);
    state.devices = data.devices.filter(device => device.alias || device.online || state.knownActive.has(device.id)); setConnection(true, 'Hub на связи');
    if (!currentDevice()) {
      state.deviceId = state.devices.find(device => device.online)?.id || state.devices[0]?.id || null;
      state.sessionId = null; state.detail = null; state.detailRevision = null;
      clearConversation(); renderMessages([]);
    }
    const device = currentDevice(); state.overview = device?.overview || null;
    state.revision = device?.revision || 0;
    if (state.deviceId) localStorage.setItem('enki.remote.device', state.deviceId);
    renderDevices(); renderHeader(); renderAvailability(); renderFreshness();
    const sessionListSignature = JSON.stringify([state.deviceId, state.overview?.projects, state.overview?.sessions, state.overview?.statuses, state.overview?.questions, state.overview?.permissions]);
    if ($('sessions-dialog').open && state.signatures.sessionList !== sessionListSignature) {
      state.signatures.sessionList = sessionListSignature; renderSessionResults();
    }
  } catch (error) {
    if (error?.name === 'AbortError' || selection !== state.selection) return;
    setConnection(false, 'Нет связи с Hub');
  }
}
function renderFreshness() {
  const device = currentDevice(), node = $('snapshot-status');
  const age = device?.updated ? Math.max(0, Math.floor((Date.now() - device.updated) / 1000)) : null;
  node.classList.toggle('offline', !state.connected || !device?.online);
  node.textContent = !device ? 'Выберите компьютер' : age === null ? 'Компьютер ещё не передал данные'
    : !state.connected || !device.online ? `Нет связи с компьютером · сохранённые данные от ${formatTime(device.updated)}`
    : `Данные компьютера: ${age < 5 ? 'только что' : age + ' с назад'} · Enki ${device.overview?.version || 'неизвестной версии'}`;
}
function renderDevices() {
  const select = $('device-select');
  const signature = JSON.stringify(state.devices.map(device => [device.id, device.name, device.online, device.appVersion]));
  if (state.signatures.devices === signature && select.value === (state.deviceId || '')) return;
  state.signatures.devices = signature; select.replaceChildren();
  for (const device of state.devices) {
    const option = el('option', '', `${device.name || 'Enki'} · ${device.online ? 'в сети' : device.overview ? 'нет связи' : 'нет данных'}`);
    option.value = device.id; select.append(option);
  }
  if (state.deviceId) select.value = state.deviceId;
  if (!state.devices.length) { const option = el('option', '', 'Нет устройств'); option.value = ''; select.append(option); }
}
async function chooseDevice(id) {
  state.deviceId = id; state.overview = currentDevice()?.overview || null;
  if ($('devices-dialog').open) $('devices-dialog').close();
  $('project-filter').value = ''; $('session-search').value = '';
  state.sessionId = null; state.detail = null;
  state.revision = 0; state.detailRevision = null;
  delete state.signatures.detail; delete state.signatures.models;
  await selectSession(null); requestSync(); openSessions();
}
function renderHeader() {
  const session = currentSession();
  $('composer').hidden = !session; const empty = $('empty'); if (empty) empty.hidden = !!session;
  $('session-title').textContent = session?.title || 'Выберите чат';
  renderFreshness();
  const status = session ? statusFor(session.id) : null;
  renderActivity();
  const offline = !!session && (!state.connected || !currentDevice()?.online);
  document.querySelector('.stop-button').hidden = offline || !['busy', 'retry', 'waiting'].includes(status);
  if (session) {
    const selected = session.model ? session.model.providerID + '\n' + session.model.id : '';
    fillModels($('model'), state.overview, state.nextModel || selected);
  }
}
function clearConversation() {
  $('alerts').replaceChildren(); $('queue').replaceChildren(); $('messages').replaceChildren();
  $('prompt').value = ''; $('dictation-status').textContent = '';
  $('jump').hidden = true; state.openTools.clear(); state.sendMode = null; renderActivity();
}
async function selectSession(id) {
  const selection = ++state.selection;
  state.sessionId = id; state.detail = null; state.nextModel = null;
  state.detailRevision = null; state.detailStale = false;
  delete state.signatures.detail; delete state.signatures.interactions; delete state.signatures.queue;
  if (id) localStorage.setItem('enki.remote.session', id);
  else localStorage.removeItem('enki.remote.session');
  renderHeader();
  clearConversation();
  const root = $('messages');
  if (id) {
    const loading = el('div', 'empty'); loading.append(el('div', 'empty-mark', '↻'), el('h1', '', currentSession()?.title || 'Загрузка сессии'), el('p', '', 'Получаю актуальную историю с устройства…')); root.append(loading);
  } else renderMessages([]);
  const area = $('prompt'); area.value = id ? sessionStorage.getItem(draftKey(state.deviceId, id)) || '' : ''; resizeComposer();
  if (state.deviceId && id) {
    const device = state.deviceId;
    const watch = (state.watch || Promise.resolve()).then(() => {
      if (selection === state.selection) return api('watch', { device, session: id }, AbortSignal.timeout(8000));
    });
    state.watch = watch.catch(() => {});
    try { await watch; }
    catch { if (selection === state.selection) toast('Чат выбран, но Hub не подтвердил подписку на его историю.', true); }
    if (selection === state.selection) requestSync();
  }
}
async function loadDetail(signal) {
  if (!state.deviceId || !state.sessionId) return;
  const publishedRevision = currentDevice()?.detailRevision;
  if (state.detail && publishedRevision && publishedRevision === state.detailRevision && !state.detailStale && Date.now() - state.detail.snapshotAt < 12000) return;
  const selection = state.selection, device = state.deviceId, session = state.sessionId;
  try {
    const data = await api(`session?device=${encodeURIComponent(device)}&session=${encodeURIComponent(session)}`, undefined, signal);
    if (selection === state.selection && device === state.deviceId && session === state.sessionId
        && data.detail?.session === session) {
      state.detailStale = !!data.stale || !!data.updated && Date.now() - data.updated > 20_000;
      state.detailRevision = data.revision ?? publishedRevision;
      state.detail = { ...data.detail, snapshotAt: data.updated }; renderDetail();
    }
  } catch (error) {
    if (!signal?.aborted && selection === state.selection) { state.detailStale = true; renderDetail(); }
  }
}
function renderDetail() {
  const detail = state.detail; if (!detail) return;
  renderActivity();
  const messageSignature = JSON.stringify([state.deviceId, detail.session, state.detailRevision || detail.messages, detail.preview, state.detailStale, detail.historyError]);
  if (state.signatures.detail !== messageSignature) {
    state.signatures.detail = messageSignature;
    const messages = [...(detail.messages || [])];
    if (!state.detailStale && detail.preview?.text) messages.push({info:{id:'preview',role:'assistant'},parts:[{type:'text',text:detail.preview.text}]});
    renderMessages(messages);
    if (!state.nextModel && detail.info?.model && !$('model').matches(':focus'))
      fillModels($('model'), state.overview, detail.info.model.providerID + '\n' + detail.info.model.id);
  }
  const interactionSignature = JSON.stringify([detail.session, detail.questions, detail.permissions]);
  if (state.signatures.interactions !== interactionSignature) {
    state.signatures.interactions = interactionSignature; renderInteractions();
  }
  const queueSignature = JSON.stringify([detail.session, detail.queue, state.detailStale]);
  if (state.signatures.queue !== queueSignature) { state.signatures.queue = queueSignature; renderQueue(detail.queue); }
}
function mode(value) {
  state.sendMode = value;
  state.targetTurn = value ? state.detail?.preview?.turn : null;
  $('prompt').placeholder = value ? 'Следующее задание…' : 'Сообщение агенту…';
}
function renderActivity() {
  const session = currentSession(), status = state.overview?.statuses?.[session?.id];
  const online = session && state.connected && currentDevice()?.online && !state.detailStale;
  const active = online && ['busy','retry','waiting'].includes(status?.type);
  const canChoose = active && state.overview?.capabilities?.liveChat && state.detail?.preview?.turn && !attention(session.id);
  if (canChoose && (!state.sendMode || (!$('prompt').value && state.targetTurn !== state.detail.preview.turn))) mode('queue');
  if (!canChoose && !$('prompt').value) mode(null);
  const tools = state.detail?.preview?.tools;
  const line = active && !attention(session.id) ? (tools?.length ? 'В работе: ' + tools.join(' · ') :
    status.inference?.task === 'compaction' ? 'Сжимает историю' : status.message || (status.type === 'busy' ? 'Выполняет задание' : statusLabel(status.type))) : '';
  if ($('activity').textContent !== line) $('activity').textContent = line;
  $('activity').hidden = !line;
  $('alerts').hidden = $('queue').hidden = !online;
}
function jumpState() {
  const list = $('messages');
  $('jump').hidden = list.scrollHeight - list.scrollTop - list.clientHeight < 60;
}
$('messages').addEventListener('scroll',jumpState,{passive:true});
$('jump').onclick = () => { $('messages').scrollTop = $('messages').scrollHeight; jumpState(); };
// Safe text-only Markdown subset. No HTML, auto-loaded images or arbitrary URLs.
function bubble(text, format) {
  const node = el('div','bubble');
  if (!format || text.length > 64000) { node.textContent = text; return node; }
  const blocks = text.split('```');
  blocks.forEach((block,i) => {
    if (i % 2) { node.append(el('pre','',block.replace(/^[\w+-]*\n/,''))); return; }
    for (const piece of block.split(/(\*\*[^*\n]{1,300}\*\*|`[^`\n]{1,300}`)/g)) {
      if (piece.startsWith('**') && piece.endsWith('**') && piece.length>4) node.append(el('strong','',piece.slice(2,-2)));
      else if (piece.startsWith('`') && piece.endsWith('`') && piece.length>2) node.append(el('code','',piece.slice(1,-1)));
      else node.append(document.createTextNode(piece));
    }
  });
  return node;
}
function renderMessages(messages) {
  const root = $('messages');
  const previousTop = root.scrollTop;
  const nearBottom = !root.querySelector('article') || root.scrollHeight - root.scrollTop - root.clientHeight < 60;
  const anchor = !nearBottom && [...root.children].find(n => n.getBoundingClientRect().bottom > root.getBoundingClientRect().top);
  const before = anchor && anchor.getBoundingClientRect().top;
  const device = currentDevice();
  const warning = device && !device.online
    ? `Нет связи с ${device.name || 'компьютером'}. Показана последняя сохранённая история; очередь и статус скрыты до восстановления связи.`
    : state.detailStale ? 'Hub не получает свежий снимок этой сессии. Повторяю запрос автоматически.' : state.detail?.historyError || '';
  if (!messages.length) {
    root.replaceChildren(); if (warning) root.append(el('div', 'queue-item', warning)); const empty = el('div', 'empty');
    empty.append(el('p', 'picker-eyebrow', device?.name || 'Удалённый доступ'));
    empty.append(el('h1', '', state.sessionId ? currentSession()?.title || 'Чат' : 'Ваши проекты и чаты'));
    empty.append(el('p', '', state.sessionId ? 'Напишите или надиктуйте первое сообщение.' : 'Откройте существующий чат или начните новый на подключённом компьютере.'));
    if (!state.sessionId) empty.append(button('Открыть проекты и чаты', openSessions, true));
    root.append(empty); return;
  }
  const old = new Map([...root.querySelectorAll('article')].map(item=>[item.dataset.key,item]));
  const rows = warning ? [el('div','queue-item',warning)] : [];
  for (const [index,message] of messages.entries()) {
    const key = String(message.info.id ?? index), cached = old.get(key), signature = JSON.stringify(message);
    if (cached && cached.signature === signature) { rows.push(cached); continue; }
    const item = el('article', `message ${message.info.role}${message.info.error ? ' error' : ''}`);
    item.append(el('div', 'message-role', message.info.role === 'user' ? 'Вы' : message.info.modelID || 'Enki'));
    const texts = (message.parts || []).filter(part => part.type === 'text' && part.text);
    if (texts.length) item.append(bubble(texts.map(part => part.text).join('\n\n'), message.info.role === 'assistant'));
    for (const part of message.parts || []) {
      if (part.type === 'reasoning' && part.text) item.append(workDetails('Рассуждение', part.text, part.id));
      if (part.type === 'tool') {
        const status = part.state?.status || 'pending';
        const title = part.state?.title || part.tool || 'Инструмент';
        const output = [part.state?.error, part.state?.output].filter(Boolean).join('\n');
        const label = ({pending:'Ожидает',running:'В работе',completed:'Готово',error:'Ошибка'})[status] || status;
        item.append(workDetails(`${title} · ${label}`, output || 'Нет текстового вывода', part.callID || part.id, status === 'error'));
      }
    }
    const steps = [...item.querySelectorAll('details.work')];
    if (steps.length > 2) {
      const group = el('details','work'); group.append(el('summary','',`Действия · ${steps.length}`), ...steps); item.append(group);
    }
    if (message.info.error) item.append(el('div', 'bubble', typeof message.info.error === 'string' ? message.info.error : JSON.stringify(message.info.error)));
    item.dataset.key = key; item.signature = signature; rows.push(item);
  }
  const retained = new Set(rows);
  for (const node of [...root.children]) if (!retained.has(node)) node.remove();
  rows.forEach((row,i) => { if (root.children[i] !== row) root.insertBefore(row,root.children[i] || null); });
  if (nearBottom) root.scrollTop = root.scrollHeight;
  else root.scrollTop = previousTop + (anchor?.isConnected ? anchor.getBoundingClientRect().top - before : 0);
  jumpState();
}
function workDetails(title, text, id, failed = false) {
  const detail = el('details', 'work'); detail.open = state.openTools.has(id);
  detail.addEventListener('toggle', () => detail.open ? state.openTools.add(id) : state.openTools.delete(id));
  detail.append(el('summary', failed ? 'tool-error' : '', title), el('pre', '', text)); return detail;
}
function renderInteractions() {
  const root = $('alerts'); root.replaceChildren();
  for (const request of state.detail?.questions || []) {
    const card = el('section', 'alert-card'); card.append(el('h3', '', 'Нужен ваш ответ'));
    const form = el('form', 'question-form');
    const fields = el('div', 'question-fields');
    request.questions.forEach((question, index) => {
      if (question.context) fields.append(el('p', 'context', question.context));
      fields.append(el('p', '', question.question));
      for (const option of question.options || []) {
        const label = el('label'), input = el('input'); input.type = question.multiple ? 'checkbox' : 'radio';
        input.name = `q-${request.id}-${index}`; input.value = option.label;
        const wrapper = el('span'); wrapper.append(document.createTextNode(option.label));
        if (option.description) wrapper.append(el('small', 'muted', ' ' + option.description));
        label.append(input, wrapper); fields.append(label);
      }
      if (question.custom !== false) {
        const custom = el('textarea'); custom.name = `custom-${index}`; custom.rows = 2;
        custom.placeholder = question.options?.length ? 'Свой вариант (необязательно)' : 'Ваш ответ'; fields.append(custom);
      }
    });
    const submit = el('button', 'primary wide', 'Ответить'); submit.type = 'submit';
    const actions = el('div', 'question-actions');
    actions.append(submit, button('Отклонить', () => void command('question.reject', { id: request.id })));
    form.append(fields, actions);
    form.addEventListener('submit', event => {
      event.preventDefault();
      const answers = request.questions.map((question, index) => {
        const selected = [...form.querySelectorAll(`input[name="q-${request.id}-${index}"]:checked`)].map(input => input.value);
        const custom = form.elements[`custom-${index}`]?.value?.trim(); if (custom) selected.push(custom); return selected;
      });
      void command('question.reply', { id: request.id, answers });
    });
    card.append(form); root.append(card);
  }
  for (const request of state.detail?.permissions || []) {
    const card = el('section', 'alert-card');
    card.append(el('h3', '', 'Нужно разрешение'), el('p', '', `${request.permission}: ${(request.patterns || []).join(', ')}`));
    const row = el('div', 'answers');
    row.append(button('Разрешить', () => void command('permission.reply', { id: request.id, reply: 'once' }), true),
      button('Всегда', () => void command('permission.reply', { id: request.id, reply: 'always' })),
      button('Отказать', () => void command('permission.reply', { id: request.id, reply: 'reject' })));
    card.append(row); root.append(card);
  }
}
function renderQueue(queue) {
  const root = $('queue'); root.replaceChildren();
  if (state.detailStale) return;
  if (queue?.items?.length && !queue.pausedReason && queue.armed) root.append(button('Приостановить очередь', () => void command('queue.pause', {})));
  for (const item of queue?.items || []) root.append(el('div', 'queue-item', `В очереди: ${item.text}`));
  for (const item of queue?.corrections || []) root.append(el('div', 'queue-item', `Уточнение: ${item.text} · ${item.state}`));
  if (queue?.pausedReason || (queue?.items?.length && queue.armed === false)) root.append(button('Возобновить очередь', () => void command('queue.resume', { model: selectModel() })));
}

async function command(kind, payload, session = state.sessionId) {
  const lock = JSON.stringify([state.deviceId,session,kind === 'stop']);
  if (!state.deviceId) return null;
  if (state.busy.has(lock)) { toast('Жду подтверждения предыдущей команды'); return null; }
  if (session && state.detailStale && kind !== 'stop') { toast('Снимок чата устарел. Обновите данные.',true); requestSync(); return null; }
  if (!state.connected || !currentDevice()?.online) { toast('Нет связи с компьютером. Команда не отправлена.', true); return null; }
  const id = crypto.randomUUID(), device = state.deviceId, selection = state.selection;
  const notify = (message, error=false) => { if (selection === state.selection && device === state.deviceId) toast(message,error); };
  state.busy.add(lock);
  try {
    const signal = AbortSignal.timeout(15000);
    const result = await api('command', { id, device, session, kind, payload },signal);
    if (result.id !== id) throw Error('Нет квитанции Hub');
    notify('Hub принял команду. Жду компьютер…');
    requestSync();
    for (let i=0;i<12;i++) {
      await new Promise(resolve=>setTimeout(resolve,i<3 ? 400 : 1000));
      const ack = await api('command?id='+encodeURIComponent(id),undefined,signal);
      if (ack.state === 'error' || ['failed','rejected','cancelled'].includes(ack.result?.receipt?.state)) {
        notify(ack.result?.error || 'Компьютер отклонил команду. Проверьте чат.',true); return null;
      }
      if (ack.state === 'done') {
        notify(ack.result?.queued ? 'Добавлено в очередь' : 'Компьютер принял команду');
        requestSync(); return result;
      }
    }
  } catch { /* never replay a mutation after an ambiguous response */ }
  finally { state.busy.delete(lock); }
  notify('Нет подтверждения. Проверьте историю и очередь перед повтором.',true);
  return null;
}

function openSessions() {
  renderSessionResults(); $('sessions-dialog').showModal();
  $('project-filter').focus();
}
function renderSessionResults() {
  state.signatures.sessionList = JSON.stringify([state.deviceId, state.overview?.projects, state.overview?.sessions, state.overview?.statuses, state.overview?.questions, state.overview?.permissions]);
  const root = $('session-results'); root.replaceChildren();
  const search = $('session-search').value.trim().toLowerCase();
  const picker = $('project-filter'), previousProject = picker.value;
  const sessions = state.overview?.sessions || [];
  const directories = [...new Set([...(state.overview?.projects || []), ...sessions.map(s => s.directory)])];
  if (picker.dataset.signature !== JSON.stringify(directories)) {
    picker.dataset.signature = JSON.stringify(directories);
    picker.replaceChildren(new Option('Все проекты', ''));
    for (const directory of directories) picker.append(new Option(projectName(directory), directory));
    picker.value = directories.includes(previousProject) ? previousProject : '';
  }
  let count = 0;
  const groups = new Map();
  for (const session of sessions) {
    const status = statusFor(session.id), needs = attention(session.id);
    if (state.sessionFilter === 'busy' && status !== 'busy' && status !== 'retry') continue;
    if (state.sessionFilter === 'attention' && !needs && status !== 'waiting') continue;
    if (state.sessionFilter === 'workshop' && !session.workshop) continue;
    if (search && !(session.title + ' ' + session.directory).toLowerCase().includes(search)) continue;
    if (picker.value && session.directory !== picker.value) continue;
    if (!groups.has(session.directory)) {
      const group = el('section', 'project-group');
      const title = el('h3', 'project-heading', projectName(session.directory)); title.title = session.directory;
      group.append(title); groups.set(session.directory, group); root.append(group);
    }
    const item = el('button', 'session-option' + (session.id === state.sessionId ? ' current' : ''));
    const text = el('span', 'option-text'); text.append(el('strong', '', session.title || 'Новый чат'));
    text.append(el('small', '', `${session.workshop ? 'Мастерская · ' : ''}${formatTime(session.time?.updated)}`)); item.append(text);
    item.append(el('span', 'session-state' + (needs ? ' attention' : ''), needs ? 'Нужен ответ' : statusLabel(status)));
    item.addEventListener('click', async () => { $('sessions-dialog').close(); await selectSession(session.id); });
    if (session.id === state.sessionId) item.setAttribute('aria-current', 'true');
    groups.get(session.directory).append(item); count++;
  }
  if (state.sessionFilter === 'all') for (const directory of directories) {
    if (groups.has(directory) || picker.value && picker.value !== directory) continue;
    if (search && !directory.toLowerCase().includes(search)) continue;
    const group = el('section', 'project-group');
    const title = el('h3', 'project-heading', projectName(directory)); title.title = directory;
    group.append(title, el('p', 'muted', 'В переданном снимке нет активных чатов этого проекта. Архивные чаты сюда не входят.'));
    root.append(group); count++;
  }
  if (!count) root.append(el('p', 'muted', 'Ничего не найдено. Измените поиск или фильтр.'));
}

function projectName(directory) { return directory.split(/[\\/]+/).filter(Boolean).at(-1) || directory; }

function openNew() {
  const devices = $('new-device'); devices.replaceChildren();
  for (const device of state.devices.filter(device => device.online)) {
    const option = el('option', '', device.name || 'Enki'); option.value = device.id; devices.append(option);
  }
  if (state.deviceId && state.devices.find(device => device.id === state.deviceId)?.online) devices.value = state.deviceId;
  updateNewProject(); $('new-dialog').showModal();
}
function newOverview() { return state.devices.find(device => device.id === $('new-device').value)?.overview || null; }
function updateNewProject() {
  const overview = newOverview(), projects = $('new-project'); projects.replaceChildren();
  for (const directory of overview?.projects || []) {
    const option = new Option(projectName(directory), directory); option.title = directory; projects.append(option);
  }
  const preferred = $('project-filter').value || currentSession()?.directory;
  if ($('new-device').value === state.deviceId && [...projects.options].some(option => option.value === preferred)) projects.value = preferred;
  fillModels($('new-model'), overview, '');
}
$('new-device').addEventListener('change', updateNewProject);
$('new-form').addEventListener('submit', async event => {
  event.preventDefault();
  const model = selectModel($('new-model')), prompt = $('new-prompt').value.trim();
  const device = $('new-device').value, directory = $('new-project').value;
  if (!device || !directory || (prompt && !model)) return toast('Выберите компьютер и проект; для первого сообщения нужна модель.', true);
  const form = event.currentTarget;
  if (form.dataset.pending) return;
  const pending = crypto.randomUUID(); form.dataset.pending = pending;
  const submit = form.querySelector('[type=submit]'); submit.disabled = true;
  const selection = state.selection;
  $('new-status').textContent = 'Жду подтверждения от компьютера…';
  try {
    const created = await api('command', { id: pending, device, session: null,
      kind: 'session.create', payload: { directory, model, prompt } });
    $('new-status').textContent = 'Hub принял запрос. Компьютер создаёт чат…';
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 1000));
      const status = await api('command?id=' + encodeURIComponent(created.id));
      if (status.state === 'done' && status.result?.session?.id) {
        if ($('new-dialog').open && selection === state.selection) {
          $('new-dialog').close(); state.deviceId = device; state.revision = 0;
          await loadOverview(); if (state.deviceId === device && state.selection === selection) await selectSession(status.result.session.id);
        }
        $('new-prompt').value = ''; toast('Чат создан.'); return;
      }
      if (status.state === 'error') throw new Error(status.result?.error || 'Не удалось создать сессию');
    }
    $('new-status').textContent = 'Нет подтверждения. Проверьте список чатов перед повтором.';
  } catch (error) { $('new-status').textContent = error.message + ' Проверьте список чатов перед повтором.'; }
  finally { delete form.dataset.pending; submit.disabled = false; }
});

function renderSettings() {
  if (!$('settings-dialog').open) return;
  const settings = state.overview?.settings;
  const signature = JSON.stringify([state.deviceId, state.connected, currentDevice()?.online, settings, state.overview?.updates, availableModels()]);
  if (state.signatures.settings === signature) return;
  state.signatures.settings = signature;
  const root = $('settings-content'); root.replaceChildren();
  if (!settings || !state.connected || !currentDevice()?.online) { root.append(el('p', '', 'Нет связи с компьютером. Настройки недоступны.')); return; }
  const grid = el('div', 'settings-grid');
  const policy = el('div', 'setting'); policy.append(el('p', 'muted', 'Доступ по умолчанию'));
  const select = el('select');
  for (const [value, label] of [['ask', 'Спрашивать'], ['read', 'Только чтение'], ['full', 'Полный доступ']]) {
    const option = el('option', '', label); option.value = value; select.append(option);
  }
  select.value = settings.defaultPolicy; policy.append(select); grid.append(policy);
  const flags = [];
  for (const [key, label] of [['compaction', 'Автосжатие истории'], ['browserEnabled', 'Браузерные инструменты'], ['lspEnabled', 'LSP']]) {
    const box = el('div', 'setting'), labelNode = el('label'), input = el('input'); input.type = 'checkbox';
    input.checked = key === 'compaction' ? settings.compaction?.enabled !== false : !!settings[key];
    labelNode.append(input, document.createTextNode(label)); box.append(labelNode); grid.append(box); flags.push([key, input]);
  }
  const advanced = el('details','work'); advanced.append(el('summary','','Параметры компьютера'),grid);
  root.append(advanced);
  const actions = el('div', 'answers');
  actions.append(button('Сохранить настройки', () => void command('settings.update', { patch: {
    defaultPolicy: select.value, browserEnabled: flags[1][1].checked, lspEnabled: flags[2][1].checked,
    compaction: { ...settings.compaction, enabled: flags[0][1].checked },
  } }, null), true));
  if (state.sessionId) actions.append(button('Сжать историю сессии', () => void command('compact', {})));
  actions.append(button('Обновить доступность моделей', () => void command('providers.refresh', {}, null)));
  advanced.append(actions);
  const models = el('section', 'settings-section'); models.append(el('h3', '', 'Доступные модели'));
  const grouped = new Map();
  for (const model of availableModels()) {
    if (!grouped.has(model.providerName)) grouped.set(model.providerName, []);
    grouped.get(model.providerName).push(`${model.name} (${Math.round(model.context / 1024)}K)`);
  }
  for (const [provider, list] of grouped) {
    const row = el('div', 'provider-row'); row.append(el('strong', '', provider), el('small', '', list.join(' · '))); models.append(row);
  }
  if (!grouped.size) models.append(el('p', 'muted', 'Нет доступных моделей.'));
  advanced.append(models);
  const updates = el('section', 'settings-section'); updates.append(el('h3', '', 'Обновление Enki'));
  const update = state.overview?.updates;
  updates.append(el('p', 'muted', update
    ? `Установлено: ${update.nativeVersion || '—'}\nДоступно: ${update.release?.version || 'нет данных'}\nЭтап: ${update.build?.stage || 'idle'}`
    : 'Запрашиваю состояние устройства…'));
  if (update?.build?.error) updates.append(el('p', 'tool-error', update.build.error));
  const updateButtons = el('div', 'answers');
  updateButtons.append(button('Проверить', () => void command('update.check', {}, null)),
    button('Скачать / собрать', () => void command('update.prepare', {}, null)),
    button('Установить и перезапустить', () => {
      if (confirm('Установить подготовленное обновление? Enki перезапустится после завершения работы агентов.'))
        void command('update.apply', {}, null);
    }, true));
  updates.append(updateButtons); root.append(updates);
}

$('dictate').addEventListener('click', async () => {
  if (state.recorder?.state === 'recording') { state.recorder.stop(); return; }
  if (state.dictationPending || !state.sessionId) return;
  const device = state.deviceId, session = state.sessionId;
  const key = draftKey(device, session);
  const isCurrent = () => state.deviceId === device && state.sessionId === session;
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder)
    return toast('Для микрофона откройте страницу по HTTPS в современном браузере.', true);
  state.dictationPending = true;
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    if (!isCurrent()) { stream.getTracks().forEach(track => track.stop()); state.dictationPending = false; return; }
    const mime = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm'].find(type => MediaRecorder.isTypeSupported(type)) || '';
    const recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : {});
    state.recorder = recorder; state.chunks = [];
    recorder.addEventListener('dataavailable', event => { if (event.data.size) state.chunks.push(event.data); });
    recorder.addEventListener('error', () => toast('Ошибка записи микрофона.', true));
    recorder.addEventListener('stop', async () => {
      clearTimeout(state.recordingTimer); stream.getTracks().forEach(track => track.stop());
      $('dictate').textContent = '🎙'; $('dictate').setAttribute('aria-label', 'Надиктовать');
      if (isCurrent()) $('dictation-status').textContent = 'Распознаю речь…';
      try {
        const form = new FormData();
        form.append('file', new Blob(state.chunks, { type: recorder.mimeType }), 'dictation.' + (recorder.mimeType.includes('mp4') ? 'm4a' : 'webm'));
        form.append('model', 'gigaam-v3-e2e-rnnt'); form.append('language', 'ru');
        const response = await fetch('/api/remote/asr', { method: 'POST', body: form });
        const value = await response.json(); if (!response.ok) throw new Error(value.error || `ASR HTTP ${response.status}`);
        const area = $('prompt'), draft = (isCurrent() ? area.value : sessionStorage.getItem(key) || '').trim();
        const transcript = [draft, value.text.trim()].filter(Boolean).join(' ');
        sessionStorage.setItem(key, transcript);
        if (isCurrent()) {
          area.value = transcript; resizeComposer(); $('dictation-status').textContent = 'Готово — проверьте текст перед отправкой';
        } else toast('Диктовка сохранена в черновике исходного чата.');
      } catch (error) { if (isCurrent()) $('dictation-status').textContent = ''; toast(error.message, true); }
      finally { state.recorder = null; state.dictationPending = false; }
    });
    recorder.start(); $('dictate').textContent = '■'; $('dictate').setAttribute('aria-label', 'Завершить запись');
    $('dictation-status').textContent = 'Идёт запись · нажмите ■ для завершения';
    state.recordingTimer = setTimeout(() => { if (recorder.state === 'recording') recorder.stop(); }, 5 * 60_000);
  } catch (error) {
    stream?.getTracks().forEach(track => track.stop()); state.recorder = null; state.dictationPending = false;
    toast('Не удалось начать запись: ' + error.message, true);
  }
});

$('composer').addEventListener('submit', async event => {
  event.preventDefault();
  const device = state.deviceId, session = state.sessionId, key = draftKey(device, session);
  const original = $('prompt').value, text = original.trim(), model = selectModel();
  if (!text || !model) return toast(!model ? 'Нет доступной модели' : 'Введите задание', true);
  if (state.sendMode && (state.detailStale || !state.connected || !currentDevice()?.online || !['busy','retry','waiting'].includes(statusFor(session)) || !state.overview?.capabilities?.liveChat || attention(session) || state.targetTurn !== state.detail?.preview?.turn)) {
    mode(null); return toast('Статус изменился. Проверьте чат перед отправкой нового задания.',true);
  }
  const field = state.sendMode === 'queue' ? 'queueText' : 'text';
  const result = await command('prompt', { [field]:text, model, ...(state.sendMode ? {turn:state.targetTurn} : {}) }, session);
  if (result) {
    if (state.deviceId === device && state.sessionId === session && $('prompt').value === original) { $('prompt').value = ''; mode(null); renderActivity(); resizeComposer(); }
    if (sessionStorage.getItem(key) === original) sessionStorage.removeItem(key);
  }
});
$('model').addEventListener('change', async () => {
  const model = selectModel(), selection = state.selection;
  if (!model || !state.sessionId) return;
  state.nextModel = $('model').value;
  if (statusFor(state.sessionId) !== 'idle') { toast('Модель для следующего задания. Текущий ответ не прервётся.'); return; }
  const result = await command('model.set',{model});
  if (selection === state.selection) {
    state.nextModel = null; delete $('model').dataset.signature;
    if (!result) renderHeader();
  }
});
function resizeComposer() { const area = $('prompt'); area.style.height = 'auto'; area.style.height = Math.min(180, area.scrollHeight) + 'px'; }
$('prompt').addEventListener('input', () => { if (state.sessionId) sessionStorage.setItem(draftKey(state.deviceId, state.sessionId), $('prompt').value); resizeComposer(); });
$('project-filter').addEventListener('change', renderSessionResults);
$('device-select').addEventListener('change', () => void chooseDevice($('device-select').value));
$('session-search').addEventListener('input', renderSessionResults);

document.addEventListener('click', event => {
  const target = event.target.closest('[data-action],[data-filter]');
  if (target?.dataset.filter) {
    state.sessionFilter = target.dataset.filter;
    document.querySelectorAll('.filter').forEach(node => node.classList.toggle('selected', node === target));
    renderSessionResults(); return;
  }
  const action = target?.dataset.action;
  if (action === 'devices') $('devices-dialog').showModal();
  if (action === 'close-devices') $('devices-dialog').close();
  if (action === 'open-menu') { $('workspace-drawer').showModal(); document.querySelector('.menu-toggle').setAttribute('aria-expanded', 'true'); }
  if (action === 'close-menu') $('workspace-drawer').close();
  if (['sessions', 'new', 'settings'].includes(action) && $('workspace-drawer').open) $('workspace-drawer').close();
  if (action === 'sessions') openSessions();
  if (action === 'close-sessions') $('sessions-dialog').close();
  if (action === 'new') openNew();
  if (action === 'close-new') $('new-dialog').close();
  if (action === 'install') { $('settings-dialog').close(); void installApp(); }
  if (action === 'close-install') $('install-dialog').close();
  if (action === 'refresh') requestSync();
  if (action === 'settings') { $('settings-dialog').showModal(); renderSettings(); }
  if (action === 'close-settings') $('settings-dialog').close();
  if (action === 'stop') void command('stop', {});
});

$('workspace-drawer').addEventListener('close', () => document.querySelector('.menu-toggle').setAttribute('aria-expanded', 'false'));
for (const id of ['workspace-drawer', 'devices-dialog', 'sessions-dialog', 'new-dialog', 'settings-dialog', 'install-dialog'])
  $(id).addEventListener('click', event => { if (event.target === $(id)) $(id).close(); });

let installPrompt = null;
window.addEventListener('beforeinstallprompt', event => { event.preventDefault(); installPrompt = event; });
window.addEventListener('appinstalled', () => { installPrompt = null; toast('Enki установлен на это устройство'); });
async function registerRemoteWorker() {
  if (!window.isSecureContext || !('serviceWorker' in navigator)) {
    state.installError = 'Браузер не считает соединение доверенным HTTPS.'; return false;
  }
  try {
    await navigator.serviceWorker.register('/remote-sw.js', { scope: '/' });
    await navigator.serviceWorker.ready; state.installError = ''; return true;
  } catch (error) {
    state.installError = error.message.includes('certificate')
      ? 'Service worker заблокирован: операционная система не доверяет сертификату Hub.'
      : 'Service worker не зарегистрирован: ' + error.message;
    return false;
  }
}
function openInstall() { renderInstall(); $('install-dialog').showModal(); }
function renderInstall() {
  const root = $('install-content'); root.replaceChildren();
  const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  const status = standalone ? 'Enki уже установлен.' : state.installError || 'Проверяю возможность установки…';
  root.append(el('p', 'install-status', status));
  if (standalone) return;
  const steps = el('ol', 'install-steps');
  if (/iPhone|iPad|iPod/i.test(navigator.userAgent)) {
    for (const text of ['Скачайте публичный сертификат Hub и откройте его.', 'Настройки → Загруженный профиль → Установить.', 'Настройки → Основные → Об этом устройстве → Доверие сертификатам: включите Hub.', 'Откройте страницу заново в Safari → Поделиться → На экран “Домой”.']) steps.append(el('li', '', text));
  } else {
    for (const text of ['Скачайте публичный сертификат Hub.', 'Добавьте его в доверенные корневые сертификаты этой ОС.', 'Закройте и снова откройте браузер, затем эту страницу.', 'Нажмите ⬇ или выберите «Установить Enki» в меню браузера.']) steps.append(el('li', '', text));
  }
  root.append(el('p', '', 'Для установки PWA система должна доверять HTTPS. Простого продолжения после предупреждения браузера недостаточно.'), steps);
  const certificate = el('a', 'certificate-link', 'Скачать публичный сертификат Hub'); certificate.href = '/remote-certificate.crt'; certificate.download = 'enki-hub.crt'; root.append(certificate);
  root.append(el('p', 'fingerprint', 'SHA-256: 55:CC:65:2F:9F:58:6D:AA:0A:EA:35:EF:93:6D:8F:3C:77:F8:6A:B5:3C:14:E8:64:3D:19:1E:35:04:20:20:FC'));
  root.append(button('Проверить снова', async () => {
    const ok = await registerRemoteWorker(); renderInstall();
    toast(ok ? 'HTTPS и service worker готовы. Перезагрузите страницу и нажмите ⬇.' : 'Сертификат ещё не доверен системой.', !ok);
  }, true));
}
async function installApp() {
  if (matchMedia('(display-mode: standalone)').matches || navigator.standalone === true)
    return toast('Enki уже работает как установленное приложение');
  if (installPrompt && !state.installError) {
    try {
      const prompt = installPrompt; installPrompt = null; await prompt.prompt();
      const choice = await prompt.userChoice;
      if (choice.outcome === 'accepted') return;
    } catch (error) { state.installError = error.message; }
  }
  openInstall();
}
if ('serviceWorker' in navigator) window.addEventListener('load', () => void registerRemoteWorker());
function viewport() {
  const v = window.visualViewport;
  if (v && v.scale === 1) document.body.style.height = `${Math.round(v.height)}px`;
}
window.visualViewport?.addEventListener('resize',viewport); viewport();
window.addEventListener('offline', () => setConnection(false, 'Нет сети'));
window.addEventListener('online', requestSync);

const synchronizer = new RemoteSynchronizer(async signal => {
  // A selected chat must become readable immediately. The overview long-poll is
  // for subsequent changes and must never delay the first detail request.
  if (state.sessionId && !state.detail) await loadDetail(signal);
  await loadOverview(signal); await loadDetail(signal);
  renderSettings();
  if (state.connected && currentDevice()?.online) $('connection').title = 'Выбрать Enki · на связи · обновлено ' + new Date().toLocaleTimeString('ru-RU');
  return { immediate: state.longPoll };
});
function requestSync() { synchronizer.refresh(); }

void (async () => {
  state.deviceId = localStorage.getItem('enki.remote.device');
  const saved = localStorage.getItem('enki.remote.session');
  await loadOverview();
  if (state.overview?.sessions?.some(session => session.id === saved)) await selectSession(saved);
  else { selectSession(null); requestSync(); }
})();
