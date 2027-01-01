/* Enki Remote — mobile-first LAN client. All model/chat content is text, never HTML. */
import { RemoteSynchronizer } from '/remote-sync.js';
import { $, state, el, button, toast, draftKey, currentDevice, currentSession } from '/remote-core.js';
import { RecentSessions, SwipeNavigation, bindDrawers } from '/remote-navigation.js';
import { activityPresentation, previewMessages } from '/remote-activity.js';
import {fieldTools,fieldBusy,limits,mobileSpeech,readAnswer} from '/remote-fields.js';
import { WebDictation } from '/remote-dictation.js';
import { composerPresentation, sameComposerIntent } from '/remote-composer.js';
import { renderContext } from '/remote-context.js';
import { compactWork, reasoningRuns } from '/remote-work.js';
import { ImageViewer, loadRemoteImage } from '/remote-images.js';
import { QueueUI } from '/remote-queue.js';
import {ScheduleUI} from '/remote-schedules.js';
import {PreviewUI,previewCard} from '/remote-preview.js';
import { SignalEvents, SignalPlayer } from '/remote-signals.js';
import {ProjectForms,projectName as projectLabel,isProjectless,projectDirectories} from '/remote-projects.js';
'use strict';

const signalEvents=new SignalEvents();
const signalPlayer=new SignalPlayer({quiet:()=>!!state.recorder || !!state.dictationPending});
function renderSignalSettings() {
  $('signal-sound').checked=signalPlayer.prefs.sound;$('signal-sound').disabled=!signalPlayer.Audio;
  $('signal-vibration').checked=signalPlayer.prefs.vibration;$('signal-vibration').disabled=typeof navigator.vibrate!=='function';
  $('signal-test').disabled=!!state.recorder || !!state.dictationPending || !(signalPlayer.prefs.sound && signalPlayer.Audio || signalPlayer.prefs.vibration && typeof navigator.vibrate==='function');
  $('signal-hint').textContent=signalPlayer.hint();
}
signalPlayer.onChange=renderSignalSettings;
$('signal-sound').addEventListener('change',event=>void signalPlayer.set('sound',event.target.checked));
$('signal-vibration').addEventListener('change',event=>void signalPlayer.set('vibration',event.target.checked));
$('signal-test').addEventListener('click',async()=>{
  const played=await signalPlayer.test();
  $('signal-hint').textContent=(played?'Тестовый сигнал запрошен. Проверьте звук и вибрацию. ':'')+signalPlayer.hint();
});
document.addEventListener('pointerdown',()=>{if(signalPlayer.prefs.sound && signalPlayer.context?.state!=='running')void signalPlayer.unlock();},{passive:true});
const imageViewer=new ImageViewer({dialog:$('image-dialog'),image:$('image-full'),status:$('image-status'),title:$('image-title')});
$('image-zoom').addEventListener('click',()=>{
  const zoomed=$('image-dialog').classList.toggle('zoomed');
  $('image-zoom').setAttribute('aria-pressed',String(zoomed));
  $('image-zoom').textContent=zoomed?'Вписать в экран':'Масштаб 100%';
});
const queueFiles=[];
const queueUI=new QueueUI({queueFiles,fieldBusy,prepare:async(files,model)=>{
  if(!state.overview?.capabilities?.firstFiles)throw Error('Обновите Enki на компьютере для изменения вложений.');
  return prepareRemoteFiles(files,model);
},root:$('queue'),dialog:$('queue-edit-dialog'),el,button,toast,command,model:selectModel,
  context:()=>({device:state.deviceId,session:state.sessionId,selection:state.selection,connected:state.connected,online:!!currentDevice()?.online,
    capable:!!state.overview?.capabilities?.queueActions,stale:state.detailStale,
    busy:state.busy.has(JSON.stringify([state.deviceId,state.sessionId,false])) || state.busy.has(JSON.stringify([state.deviceId,state.sessionId,true])),
    canSteer:['busy','retry','waiting'].includes(statusFor(state.sessionId)) && !attention(state.sessionId) && !!state.detail?.preview?.canSteer,turn:state.detail?.preview?.turn}),
  apply:queue=>{if(state.detail){state.detail.queue=queue;state.signatures.queue=null;renderDetail();}}});
const previewUI=new PreviewUI($,api);
const scheduleUI=new ScheduleUI({$,el,button,command,
  context:()=>({device:state.deviceId,session:state.sessionId,selection:state.selection,connected:state.connected,online:!!currentDevice()?.online,
    stale:state.detailStale || state.detail?.session!==state.sessionId,capable:!!state.overview?.capabilities?.scheduleActions}),
  apply:result=>{if(!state.detail)return;state.detail.schedules=(state.detail.schedules || []).flatMap(t=>t.id===result.removed?[]:t.id===result.summary?.id?[result.summary]:[t]);renderSchedules();}});
function renderSchedules(){previewUI.select(state.deviceId,state.sessionId);scheduleUI.render(state.detail?.session===state.sessionId?state.detail.schedules || []:[]);}
const firstFiles=[];
const projectForms=new ProjectForms({$,state,currentSession,selectModel,fillModels,api,command,toast,firstFiles,prepareRemoteFiles,
  onCreated:async(session,device,selection)=>{state.deviceId=device;state.revision=0;await loadOverview();if(state.deviceId===device && state.selection===selection)await selectSession(session.id);},
  onMoved:async(session,scope)=>{
    state.overview.sessions=state.overview.sessions.map(s=>s.id===session.id?session:s);
    if(!isProjectless(session.directory,state.overview))state.overview.projects=[...new Set([...(state.overview.projects || []),session.directory])];
    $('project-filter').value='';renderHeader();renderRecent();state.detailRevision=null;state.revision=0;requestSync();
  }});
const recent = new RecentSessions(localStorage);
const openDrawer = bindDrawers([[document.querySelector('.menu-toggle'), $('workspace-drawer')], [$('connection'), $('devices-dialog')]]);
const swipes = new SwipeNavigation({
  viewport:$('conversation-viewport'), content:$('conversation'), neighbor:$('swipe-neighbor'),
  getCurrent:() => ({device:state.deviceId,session:state.sessionId}),
  getSessions:() => recent.list(state.overview?.sessions || [], state.sessionId),
  select:selectSession, blocked:() => state.preparingFiles || !!state.recorder || !!state.dictationPending,
});
function renderRecent() {
  recent.setDevice(state.deviceId);
  const root = $('recent-sessions'); root.replaceChildren();
  for (const session of recent.list(state.overview?.sessions || [], state.sessionId)) {
    const row = button(session.title || 'Чат', () => { $('workspace-drawer').close(); void selectSession(session.id); });
    row.className = 'recent-session'; row.setAttribute('aria-current', String(session.id === state.sessionId)); root.append(row);
  }
  root.parentElement.hidden = !root.childElementCount;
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
  if(!connected || !currentDevice()?.online){signalEvents.reset();signalPlayer.silence(true);}
  const node = $('connection');
  const online = connected && !!currentDevice()?.online;
  const description = !connected ? label : online ? 'Компьютер на связи' : 'Нет связи с компьютером';
  node.classList.toggle('online', online); node.setAttribute('aria-label', 'Панель Enki: ' + description); node.title = 'Панель Enki · ' + description;
  renderAvailability(); renderFreshness();
  if (!connected) { renderHeader(); renderActivity(); }
}
function renderAvailability() {
  const available = state.connected && !!currentDevice()?.online;
  const indicator = $('connection');
  const description = available ? 'Компьютер на связи' : state.connected ? 'Нет связи с компьютером' : 'Нет связи с Hub';
  indicator.classList.toggle('online', available); indicator.setAttribute('aria-label', 'Панель Enki: ' + description); indicator.title = 'Панель Enki · ' + description;
  $('device-name').textContent = currentDevice()?.name || 'Выберите Enki';
  $('device-status').textContent = available ? 'В сети' : description;
  $('device-status').classList.toggle('online', available);
  $('new-nav').disabled = !state.connected || !state.devices.some(device => device.online);
  $('new-project-nav').disabled=!state.connected || !state.devices.some(d=>d.online && d.overview?.capabilities?.createProject);
  renderMoveAvailability();
  for (const control of $('composer').querySelectorAll('button:not(#dictate),select')) control.disabled = !available || state.preparingFiles;
  $('dictate').disabled = state.preparingFiles;
  for(const control of $('attachments').querySelectorAll('.attachment-preview'))control.disabled=false;
  renderComposerAction(); renderContextMeter(); renderQueue(state.detail?.queue);renderSchedules();
}
function renderMoveAvailability() {
  const session=currentSession(),available=state.connected && currentDevice()?.online;
  $('move-nav').disabled=!available || !state.overview?.capabilities?.moveSession || !session || session.workshop || statusFor(session.id)!=='idle' || attention(session.id) || state.detailStale || state.detail?.session!==session.id || !!state.detail?.queue?.items?.length;
  $('move-nav').title=state.overview?.capabilities?.moveSession?'Доступно для завершённого чата без очереди.':'Для переноса обновите Enki до 2.0.322.';
}
function renderContextMeter() {
  renderContext({button:$('context-meter'),arc:$('context-arc'),label:$('context-percent'),body:$('context-value'),
    detail:state.detail,overview:state.overview,session:currentSession(),stale:state.detailStale || !state.connected || !currentDevice()?.online});
  $('context-meter').disabled=false;
}
function composerState() {
  const running=['busy','retry','waiting'].includes(statusFor(state.sessionId));
  const hasDraft=!!$('prompt').value.trim() || !!state.pendingFiles?.length;
  const canQueue=!!state.overview?.capabilities?.liveChat && !!state.detail?.preview?.turn;
  return composerPresentation({running,hasDraft,online:state.connected && !!currentDevice()?.online,
    stale:state.detailStale,canQueue,canSteer:canQueue && !attention(state.sessionId) && !!state.detail?.preview?.canSteer,
    blocked:state.preparingFiles || state.dictationPending || state.busy.has(JSON.stringify([state.deviceId,state.sessionId,false])) || state.busy.has(JSON.stringify([state.deviceId,state.sessionId,true])),
    hasModel:!!selectModel()});
}
function composerIntent(action=composerState().action) {
  return {device:state.deviceId,session:state.sessionId,action,turn:state.detail?.preview?.turn || null};
}
function renderComposerAction() {
  const presentation=composerState(), primary=$('primary-action'), correct=$('correct-now');
  primary.dataset.mode=presentation.action;primary.textContent=presentation.icon;
  primary.setAttribute('aria-label',presentation.label);primary.title=presentation.label;primary.disabled=presentation.disabled;
  correct.hidden=!presentation.correction;correct.disabled=presentation.correctionDisabled;
  $('prompt').placeholder=presentation.action==='send'?'Сообщение агенту…':'Следующее задание…';
}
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
        name: model.name || id, access: model.access?.state || null, context: model.limit?.context || 0,
        vision: !!model.capabilities?.input?.image });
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
      state.sessionId = null; state.detail = null; state.detailRevision = null; state.pendingFiles = [];
      clearConversation(); renderMessages([]);
    }
    const device = currentDevice(); state.overview = device?.overview || null;
    state.revision = device?.revision || 0;
    if (state.deviceId) localStorage.setItem('enki.remote.device', state.deviceId);
    renderDevices(); renderHeader(); renderAvailability(); renderFreshness(); renderRecent();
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
  swipes.remember(); swipes.cancel();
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
  renderActivity();
  if (session) {
    const selected = session.model ? session.model.providerID + '\n' + session.model.id : '';
    fillModels($('model'), state.overview, state.nextModel || selected);
  }
  renderComposerAction(); renderContextMeter();renderSchedules();
}
function clearConversation() {
  stopReading();
  $('context-dialog').close();
  for(const area of $('alerts').querySelectorAll('textarea'))area.dispatchEvent(new Event('enki-reset'));
  if($('worker-list'))$('worker-list').hidden=true;
  previewUI.select(null,null);
  $('alerts').replaceChildren(); $('queue').replaceChildren(); $('messages').replaceChildren();
  $('prompt').value = ''; $('dictation-status').textContent = '';
  $('jump').hidden = true; state.openTools.clear(); renderAttachments(); renderActivity();
}
async function selectSession(id, options = {}) {
  imageViewer.close();queueUI.close();scheduleUI.close();signalEvents.reset();signalPlayer.silence(true);
  swipes.remember(); swipes.cancel();
  recent.setDevice(state.deviceId); recent.visit(id, options.swipe); renderRecent();
  const selection = ++state.selection;
  state.sessionId = id; state.detail = null; state.nextModel = null;
  $('gpu-choice').hidden=true; $('gpu-choice').replaceChildren();
  dictation.render();
  state.pendingFiles = id ? [...(state.fileDrafts.get(draftKey(state.deviceId, id)) || [])] : [];
  state.detailRevision = null; state.detailStale = false;
  delete state.signatures.detail; delete state.signatures.interactions; delete state.signatures.queue;
  if (id) localStorage.setItem('enki.remote.session', id);
  else localStorage.removeItem('enki.remote.session');
  renderHeader(); renderRecent();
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
      state.detail = { ...data.detail, snapshotAt: data.updated };
      const signal=signalEvents.observe({device,session,detail:state.detail,fresh:state.connected && currentDevice()?.online && !state.detailStale});
      if(signal)signalPlayer.emit(signal);
      renderDetail();
    }
  } catch (error) {
    if (!signal?.aborted && selection === state.selection) { state.detailStale = true; signalEvents.reset(); renderDetail(); }
  }
}
function renderWorkers(detail) {
  const jobs=detail.workers||[], id=detail.session, device=state.deviceId;
  let box=$('worker-list');
  if(!box){box=document.createElement('details');box.id='worker-list';$('queue').before(box);}
  box.hidden=!jobs.length||state.sessionId!==id;
  const signature=JSON.stringify([device,id,jobs,state.detailStale,state.connected]);
  if(box.dataset.view===signature)return;
  box.dataset.view=signature;
  const title=document.createElement('summary');title.textContent=`Воркеры · ${jobs.length}`;box.replaceChildren(title);
  const labels={accepted:'Очередь',dispatching:'Подготовка',running:'Работает',completed:'Завершён',cancelled:'Остановлен',failed:'Ошибка'};
  for(const job of jobs.slice().reverse()){
    const row=document.createElement('div'),out=document.createElement('p');
    row.textContent=`${job.title} · ${job.model.modelID} · ${labels[job.state]||job.state} `;
    const active=['accepted','dispatching','running'].includes(job.state);
    const action=button(active?'Остановить':'Отчёт',async()=>{
      if(state.sessionId!==id||state.deviceId!==device||state.detailStale)return;
      const reply=await command(active?'worker.cancel':'worker.result',{key:job.key},id);
      if(reply&&!active)out.textContent=reply.result?.result||reply.result?.error||'Нет отчёта';
    });action.disabled=state.detailStale||!state.connected;row.append(action,out);box.append(row);
  }
}
function renderDetail() {
  const detail = state.detail; if (!detail) return;
  renderWorkers(detail);
  renderActivity(); renderContextMeter();renderMoveAvailability();renderSchedules();
  const messageSignature = JSON.stringify([state.deviceId, detail.session, state.detailRevision || detail.messages, detail.preview, state.detailStale, detail.historyError]);
  if (state.signatures.detail !== messageSignature) {
    state.signatures.detail = messageSignature;
    renderMessages(previewMessages(detail, state.detailStale));
    if (!state.nextModel && detail.info?.model && !$('model').matches(':focus'))
      fillModels($('model'), state.overview, detail.info.model.providerID + '\n' + detail.info.model.id);
  }
  const interactionSignature = JSON.stringify([detail.session, detail.questions, detail.permissions]);
  if (state.signatures.interactions !== interactionSignature) {
    state.signatures.interactions = interactionSignature; renderInteractions();
  }
  const queueSignature = JSON.stringify([state.deviceId,detail.session,detail.queue,state.detailStale,state.connected,currentDevice()?.online,detail.preview?.turn,detail.preview?.canSteer,statusFor(state.sessionId)]);
  if (state.signatures.queue !== queueSignature) { state.signatures.queue = queueSignature; renderQueue(detail.queue); }
}
function renderActivity() {
  const session = currentSession(), status = state.overview?.statuses?.[session?.id];
  const online = session && state.connected && currentDevice()?.online && !state.detailStale;
  const active = online && ['busy','retry','waiting'].includes(status?.type);
  const presentation = activityPresentation({status, preview:state.detail?.preview, active, attention:session && attention(session.id), stale:state.detailStale});
  const signature = JSON.stringify(presentation);
  if ($('activity').dataset.signature !== signature) {
    const summary = el('span','activity-title',presentation.title);
    const body = el('span','activity-detail',presentation.detail);
    $('activity').replaceChildren(summary, ...(presentation.detail ? [body] : [])); $('activity').dataset.signature = signature;
  }
  $('activity').hidden = !presentation.title;
  $('alerts').hidden = $('queue').hidden = !online;
  renderComposerAction();
}
function jumpState() {
  const list = $('messages');
  $('jump').hidden = list.scrollHeight - list.scrollTop - list.clientHeight < 60;
}
$('messages').addEventListener('scroll',jumpState,{passive:true});
$('jump').onclick = () => { $('messages').scrollTop = $('messages').scrollHeight; jumpState(); };
// Safe text-only Markdown. Never assign HTML strings or fetch embedded resources.
function safeHttpUrl(href) {
  try { const url = new URL(href); return (url.protocol === 'https:' || url.protocol === 'http:') && url.hostname ? url.href : null; }
  catch { return null; }
}
async function copyText(text) {
  if (navigator.clipboard?.writeText) {
    try { await navigator.clipboard.writeText(text); return; } catch { /* try the user-gesture fallback */ }
  }
  const area = el('textarea'); area.value = text; area.readOnly = true; area.style.cssText = 'position:fixed;opacity:0'; document.body.append(area); area.select();
  try { if (!document.execCommand?.('copy')) throw Error('copy unavailable'); } finally { area.remove(); }
}
function inlineMarkdown(target, text) {
  const pattern = /(`[^`\n]+`|\*\*[^*\n]+\*\*|~~[^~\n]+~~|\[[^\]\n]+\]\([^)\s]+\)|\*[^*\n]+\*|_[^_\n]+_)/g;
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    if (match.index > last) target.append(text.slice(last, match.index));
    const token = match[0]; last = match.index + token.length;
    if (token.startsWith('`')) target.append(el('code', '', token.slice(1, -1)));
    else if (token.startsWith('**') && token.length > 4 && !/^\s|\s$/.test(token.slice(2, -2))) target.append(el('strong', '', token.slice(2, -2)));
    else if (token.startsWith('~~') && token.length > 4) target.append(el('del', '', token.slice(2, -2)));
    else if (token.startsWith('[')) {
      const parts = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token), url = parts && safeHttpUrl(parts[2]);
      if (url) { const link = el('a', '', parts[1]); link.href = url; link.target = '_blank'; link.rel = 'noopener noreferrer'; target.append(link); }
      else target.append(document.createTextNode(token));
    }
    else if ((token.startsWith('*') || token.startsWith('_')) && token.length > 2 && !/^\s|\s$/.test(token.slice(1, -1))) target.append(el('em', '', token.slice(1, -1)));
    else target.append(document.createTextNode(token));
  }
  if (last < text.length) target.append(text.slice(last));
}
function renderCodeBlock(root, code, language) {
  if (language === 'enki-details') {
    const details = el('details', 'progress-details'); details.append(el('summary', '', 'Технические подробности'), el('pre', '', code)); root.append(details); return;
  }
  const card = el('div', 'code-card'), bar = el('div', 'code-toolbar');
  bar.append(el('span', 'code-language', language || 'Код'));
  const copy = button('Копировать', async () => {
    try {
      await copyText(code); copy.textContent = 'Скопировано';
      clearTimeout(copy.timer); copy.timer = setTimeout(() => { if (copy.isConnected) copy.textContent = 'Копировать'; }, 1600);
    } catch { toast('Не удалось скопировать код', true); }
  });
  copy.className = 'code-copy'; copy.setAttribute('aria-label', 'Копировать код');
  bar.append(copy); card.append(bar, el('pre', '', code)); root.append(card);
}
function tableCells(line) {
  const value = line.trim().replace(/^\|/, '').replace(/\|$/, ''); return value.split('|').map(cell => cell.trim());
}
const isTableSeparator = line => { const cells = tableCells(line); return cells.length > 0 && cells.every(cell => /^:?-{3,}:?$/.test(cell)); };
const listItem = line => /^\s{0,3}([-*+]|\d+[.)])\s+(.*)$/.exec(line);
function blockStart(line, next) {
  return /^\s{0,3}(`{3,}|~{3,})/.test(line) || /^\s{0,3}(#{1,6})\s+/.test(line)
    || /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line) || /^\s{0,3}>\s?/.test(line) || !!listItem(line)
    || (line.includes('|') && next !== undefined && isTableSeparator(next));
}
function markdownBlocks(root, source) {
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    const fence = /^\s{0,3}(`{3,}|~{3,})\s*([\w.+#-]*)\s*$/.exec(line);
    if (fence) {
      const character = fence[1][0], minimum = fence[1].length; let end = i + 1;
      while (end < lines.length) {
        const marker = lines[end].trim();
        if (marker.length >= minimum && marker && [...marker].every(ch => ch === character)) break;
        end++;
      }
      renderCodeBlock(root, lines.slice(i + 1, end).join('\n'), fence[2]); i = end < lines.length ? end + 1 : end; continue;
    }
    if (/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) { root.append(el('hr')); i++; continue; }
    const heading = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (heading) {
      const node = el('h' + Math.min(4, heading[1].length)); inlineMarkdown(node, heading[2]); root.append(node); i++; continue;
    }
    if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const header = tableCells(line), align = tableCells(lines[i + 1]), rows = []; let j = i + 2;
      while (j < lines.length && lines[j].trim() && lines[j].includes('|')) { rows.push(tableCells(lines[j])); j++; }
      const wrap = el('div', 'md-table-scroll'), table = el('table'), thead = el('thead'), headRow = el('tr');
      header.forEach((cell, column) => { const th = el('th'); inlineMarkdown(th, cell); if (align[column]?.startsWith(':') && align[column]?.endsWith(':')) th.style.textAlign = 'center'; else if (align[column]?.endsWith(':')) th.style.textAlign = 'right'; headRow.append(th); });
      thead.append(headRow); table.append(thead);
      if (rows.length) {
        const tbody = el('tbody');
        for (const row of rows) { const tr = el('tr'); for (let column = 0; column < header.length; column++) { const td = el('td'); inlineMarkdown(td, row[column] || ''); if (align[column]?.endsWith(':')) td.style.textAlign = align[column].startsWith(':') ? 'center' : 'right'; tr.append(td); } tbody.append(tr); }
        table.append(tbody);
      }
      wrap.append(table); root.append(wrap); i = j; continue;
    }
    if (/^\s{0,3}>\s?/.test(line)) {
      const quote = el('blockquote'), inner = [];
      while (i < lines.length && /^\s{0,3}>\s?/.test(lines[i])) { inner.push(lines[i].replace(/^\s{0,3}>\s?/, '')); i++; }
      markdownBlocks(quote, inner.join('\n')); root.append(quote); continue;
    }
    const firstItem = listItem(line);
    if (firstItem) {
      const ordered = /\d/.test(firstItem[1]), list = el(ordered ? 'ol' : 'ul', 'md-list'); let j = i;
      while (j < lines.length) {
        const item = listItem(lines[j]); if (!item || /\d/.test(item[1]) !== ordered) break;
        const li = el('li'); inlineMarkdown(li, item[2]); j++;
        while (j < lines.length && /^\s{2,}\S/.test(lines[j]) && !listItem(lines[j])) { li.append(document.createElement('br')); inlineMarkdown(li, lines[j].trim()); j++; }
        list.append(li);
      }
      root.append(list); i = j; continue;
    }
    const paragraph = el('p'), parts = []; let j = i;
    while (j < lines.length && lines[j].trim() && !blockStart(lines[j], lines[j + 1])) { parts.push(lines[j]); j++; }
    if (!parts.length) { parts.push(line); j = i + 1; }
    parts.forEach((part, index) => { if (index) paragraph.append(document.createElement('br')); inlineMarkdown(paragraph, part); });
    root.append(paragraph); i = j;
  }
}
function bubble(text, format) {
  const node = el('div','bubble');
  if (!format || text.length > 64000) { node.textContent = text; return node; }
  node.classList.add('rich'); markdownBlocks(node, text); return node;
}
function boundedText(value, limit = 12000) {
  const text = typeof value === 'string' ? value : value === undefined ? '' : JSON.stringify(value, null, 2) || String(value);
  if (text.length <= limit) return text;
  const half = Math.floor(limit / 2); return text.slice(0, half) + '\n…\n' + text.slice(-half);
}
function toolDetails(part) {
  const st = part.state || { status: 'pending' }, status = st.status || 'pending', failed = status === 'error';
  const id = part.callID || part.id, title = st.title || part.tool || 'Инструмент';
  const label = ({ pending:'Ожидает', running:'В работе', completed:'Готово', error:'Ошибка' })[status] || status;
  const elapsed = st.time?.start && st.time?.end ? Math.max(0, st.time.end - st.time.start) : null;
  const duration = elapsed === null ? '' : elapsed < 100 ? ' · <0,1 с' : ` · ${(elapsed / 1000).toFixed(1).replace('.', ',')} с`;
  const detail = el('details', 'work tool-work'); detail.open = state.openTools.has(id) || failed;
  detail.addEventListener('toggle', () => detail.open ? state.openTools.add(id) : state.openTools.delete(id));
  detail.append(el('summary', failed ? 'tool-error' : '', `${title} · ${label}${duration}`));
  const body = el('div', 'work-body'), sections = [['Запрос', boundedText(st.input, 6000), ''], ['Результат', boundedText(st.output), ''], ['Ошибка', boundedText(st.error, 6000), 'tool-error']];
  let any = false;
  for (const [heading, value, tone] of sections) {
    if (!value) continue; any = true;
    body.append(el('div', 'work-label' + (tone ? ' ' + tone : ''), heading), el('pre', tone, value));
  }
  if (!any) body.append(el('pre', '', 'Нет текстового вывода'));
  detail.append(body); return detail;
}
function messageError(error) {
  if (!error) return '';
  if (typeof error === 'string') return error;
  if (typeof error === 'object') return String(error.message || error.error || error.data?.message || error.name || 'Ошибка выполнения');
  return String(error);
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
  for (const [index,message] of compactWork(messages).entries()) {
    const key = String(message.info.id ?? index), cached = old.get(key), signature = JSON.stringify(message);
    if (cached && cached.signature === signature) { rows.push(cached); continue; }
    const item = el('article', `message ${message.info.role}${message.info.error ? ' error' : ''}`);
    item.append(el('div', 'message-role', message.info.role === 'user' ? 'Вы' : message.info.modelID || 'Enki'));
    const texts = (message.parts || []).filter(part => part.type === 'text' && part.text && !part.synthetic && !part.ignored);
    if (texts.length) {
      const text=texts.map(part => part.text).join('\n\n');
      item.append(bubble(text,message.info.role==='assistant'));
      if(message.info.role==='assistant' && key!=='preview'){
        const copy=button('Копировать ответ',async()=>{try{await copyText(text);copy.textContent='Скопировано';setTimeout(()=>{copy.textContent='Копировать ответ';},1800);}catch{toast('Не удалось скопировать ответ.',true);}});
        copy.className='copy-answer';const read=readAnswer(key,text);read.className='copy-answer';item.append(copy,read);
      }
    }
    const files = (message.parts || []).filter(part => part.type === 'file');
    if (files.length) {
      const list = el('div', 'message-files');
      for (const part of files) {
        const isImage=part.mime?.startsWith('image/');
        const chip = isImage?button('',()=>openHistoryImage(message.info.id,part)):el('span','message-file');
        chip.className='message-file';
        if(isImage)chip.setAttribute('aria-label',`Открыть изображение: ${part.filename || 'изображение'}`);
        chip.append(el('span', '', isImage ? '🖼' : '📄'), el('span', '', part.filename || (isImage ? 'изображение' : 'файл')));
        list.append(chip);
      }
      item.append(list);
    }
    const workParts=reasoningRuns(message.parts);
    const reasoningCount=(message.parts || []).filter(p=>p.type==='reasoning' && p.text && !p.synthetic && !p.ignored).length;
    const toolCount=workParts.filter(p=>p.type==='tool').length;
    let workRoot=item;
    if(message.remoteWork && reasoningCount+toolCount>1) {
      const group=el('details','work work-thread'),id='work:'+key;
      const failed=workParts.some(p=>p.type==='tool' && p.state?.status==='error');
      group.open=state.openTools.has(id) || failed;
      group.addEventListener('toggle',()=>group.open?state.openTools.add(id):state.openTools.delete(id));
      group.append(el('summary',failed?'tool-error':'',`${reasoningCount?`Рассуждения: ${reasoningCount}`:'Действия'}${toolCount?`${reasoningCount?' · действия: ':': '}${toolCount}`:''}${failed?' · ошибка':''}`));
      workRoot=el('div','work-group-body');group.append(workRoot);item.append(group);
    }
    for (const part of workParts) {
      if (part.type === 'reasoning') {
        if(workRoot!==item)workRoot.append(el('pre','work-reasoning',part.text));
        else workRoot.append(workDetails(part.count>1?`Рассуждения · ${part.count}`:'Рассуждение',part.text,part.id));
      }
      if (part.type === 'tool') {
        workRoot.append(toolDetails(part));
        const card=previewCard(part);if(card)item.append(card);
      }
    }
    const steps = [...item.querySelectorAll('details.tool-work')];
    if (steps.length > 2 && workRoot===item) {
      const failed = steps.filter(step => step.querySelector('summary.tool-error')).length;
      const group = el('details','work tool-group'); group.open = failed > 0;
      group.append(el('summary', failed ? 'tool-error' : '', `Действия · ${steps.length}${failed ? ` · ошибок ${failed}` : ''}`));
      const body = el('div','work-group-body'); body.append(...steps); group.append(body); item.append(group);
    }
    const errorText = messageError(message.info.error);
    if (errorText) item.append(el('div', 'bubble error-text', errorText));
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
  const detail = el('details', 'work reasoning-work'); detail.open = state.openTools.has(id);
  detail.addEventListener('toggle', () => detail.open ? state.openTools.add(id) : state.openTools.delete(id));
  detail.append(el('summary', failed ? 'tool-error' : '', title), el('pre', '', text)); return detail;
}
function renderInteractions() {
  const root = $('alerts');
  const existing=new Map([...root.querySelectorAll('[data-question-key]')].map(card=>[card.dataset.questionKey,card]));
  root.replaceChildren();
  for (const request of state.detail?.questions || []) {
    const questionKey=JSON.stringify([state.deviceId,state.sessionId,request.id,request.questions]);
    if(existing.has(questionKey)){root.append(existing.get(questionKey));existing.delete(questionKey);continue;}
    const files=request.questions.map(()=>[]);
    const card = el('section', 'alert-card');card.dataset.questionKey=questionKey; card.append(el('h3', '', 'Нужен ваш ответ'));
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
        custom.setAttribute('aria-label',`Ответ на вопрос ${index+1}`);
        fieldTools(custom,{files:state.overview?.capabilities?.questionFiles?files[index]:null});
        if(!question.multiple){
          custom.oninput=()=>{if(custom.value.trim())for(const option of fields.querySelectorAll('input[type=radio]'))if(option.name===`q-${request.id}-${index}`)option.checked=false;};
          for(const option of fields.querySelectorAll('input[type=radio]'))if(option.name===`q-${request.id}-${index}`)option.onchange=()=>{custom.value='';};
        }
      }
    });
    const submit = el('button', 'primary wide', 'Ответить'); submit.type = 'submit';
    const actions = el('div', 'question-actions');
    actions.append(submit, button('Отклонить', () => void command('question.reject', { id: request.id })));
    form.append(fields, actions);
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if(fieldBusy())return toast('Сначала завершите диктовку.',true);
      if(submit.disabled)return;
      const answers = request.questions.map((question, index) => {
        const selected = [...form.querySelectorAll(`input[name="q-${request.id}-${index}"]:checked`)].map(input => input.value);
        const custom = form.elements[`custom-${index}`]?.value?.trim(); if (custom) selected.push(custom);
        if(!selected.length&&files[index].length)selected.push('См. вложения к вопросу №'+(index+1));return selected;
      });
      if(answers.some(a=>!a.length))return toast('Ответьте на каждый вопрос.',true);
      const all=files.flat(),indexes=files.flatMap((group,i)=>group.map(()=>i));
      if(all.length>6)return toast('До 6 вложений на один ответ.',true);
      const selection=state.selection;
      const controls=[...form.elements].filter(x=>!x.disabled);for(const x of controls)x.disabled=true;
      try {
        const attachments=all.length?await prepareRemoteFiles(all,selectModel()):[];
        if(!form.isConnected||selection!==state.selection)return;
        await command(all.length?'question.reply.files':'question.reply',{id:request.id,answers,...(all.length?{attachments,fields:indexes}:{})});
      }catch(e){toast(e.message,true);}finally{for(const x of controls)x.disabled=false;}
    });
    card.append(form); root.append(card);
  }
  for(const card of existing.values())for(const area of card.querySelectorAll('textarea'))area.dispatchEvent(new Event('enki-reset'));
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
function renderQueue(queue) {queueUI.render(queue);}

async function command(kind, payload, session = state.sessionId) {
  const lock = JSON.stringify([state.deviceId,session,kind === 'stop']);
  if (!state.deviceId) return null;
  if (state.busy.has(lock)) { toast('Жду подтверждения предыдущей команды'); return null; }
  if (session && state.detailStale && kind !== 'stop') { toast('Снимок чата устарел. Обновите данные.',true); requestSync(); return null; }
  if (!state.connected || !currentDevice()?.online) { toast('Нет связи с компьютером. Команда не отправлена.', true); return null; }
  const id = crypto.randomUUID(), device = state.deviceId, selection = state.selection;
  const notify = (message, error=false) => { if (selection === state.selection && device === state.deviceId) toast(message,error); };
  state.busy.add(lock); renderComposerAction(); renderQueue(state.detail?.queue);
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
        requestSync(); return {...result,result:ack.result};
      }
    }
  } catch { /* never replay a mutation after an ambiguous response */ }
  finally { state.busy.delete(lock); renderComposerAction(); renderQueue(state.detail?.queue); }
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
  const directories = [...new Set([...projectDirectories(state.overview), ...sessions.map(s => s.directory).filter(d=>!isProjectless(d,state.overview))])];
  if (picker.dataset.signature !== JSON.stringify(directories)) {
    picker.dataset.signature = JSON.stringify(directories);
    picker.replaceChildren(new Option('Все проекты', ''),new Option('Вне проекта','@outside'));
    for (const directory of directories) picker.append(new Option(projectName(directory), directory));
    picker.value = previousProject==='@outside' || directories.includes(previousProject) ? previousProject : '';
  }
  let count = 0;
  const groups = new Map();
  for (const session of sessions) {
    const status = statusFor(session.id), needs = attention(session.id);
    if (state.sessionFilter === 'busy' && status !== 'busy' && status !== 'retry') continue;
    if (state.sessionFilter === 'attention' && !needs && status !== 'waiting') continue;
    if (state.sessionFilter === 'workshop' && !session.workshop) continue;
    if (search && !(session.title + ' ' + session.directory).toLowerCase().includes(search)) continue;
    const groupKey=isProjectless(session.directory,state.overview)?'@outside':session.directory;
    if (picker.value && groupKey !== picker.value) continue;
    if (!groups.has(groupKey)) {
      const group = el('section', 'project-group');
      const title = el('h3', 'project-heading', groupKey==='@outside'?'Вне проекта':projectName(session.directory));
      if(groupKey!=='@outside')title.title=session.directory;
      group.append(title); groups.set(groupKey, group); root.append(group);
    }
    const item = el('button', 'session-option' + (session.id === state.sessionId ? ' current' : ''));
    const text = el('span', 'option-text'); text.append(el('strong', '', session.title || 'Новый чат'));
    text.append(el('small', '', `${session.workshop ? 'Мастерская · ' : ''}${formatTime(session.time?.updated)}`)); item.append(text);
    item.append(el('span', 'session-state' + (needs ? ' attention' : ''), needs ? 'Нужен ответ' : statusLabel(status)));
    item.addEventListener('click', async () => { $('sessions-dialog').close(); await selectSession(session.id); });
    if (session.id === state.sessionId) item.setAttribute('aria-current', 'true');
    groups.get(groupKey).append(item); count++;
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

function projectName(directory) {return projectLabel(directory,state.overview);}

function openNew(mode) {projectForms.openNew(mode);}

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

const MAX_REMOTE_FILES = 6, MAX_IMAGE_BYTES = 25 * 1024 * 1024, MAX_TEXT_BYTES = 2 * 1024 * 1024;
const REMOTE_PAYLOAD_BUDGET = 1400000;
const REMOTE_TEXT_EXT = /\.(txt|md|markdown|json|jsonc|csv|tsv|log|yml|yaml|xml|html|css|js|jsx|ts|tsx|py|rs|go|sh|sql|toml|ini|conf|tex|rst|java|kt|c|cpp|h|hpp|swift|php|rb|cs|vue|svelte|diff|patch)$/i;
function formatBytes(bytes) { return bytes < 1024 ? `${bytes} Б` : bytes < 1048576 ? `${Math.max(1, Math.round(bytes / 1024))} КБ` : `${(bytes / 1048576).toFixed(1).replace('.', ',')} МБ`; }
function remoteFileKind(file) {
  const mime = (file.type || '').split(';')[0].toLowerCase();
  if (mime.startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp|heic|heif)$/i.test(file.name)) return 'image';
  if (mime.startsWith('text/') || ['application/json', 'application/xml', 'application/javascript'].includes(mime) || REMOTE_TEXT_EXT.test(file.name)) return 'text';
  return 'unsupported';
}
function bytesBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}
async function decodeImage(file) {
  if (typeof createImageBitmap === 'function') return createImageBitmap(file);
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file), image = new Image();
    image.onload = () => { URL.revokeObjectURL(url); resolve(image); };
    image.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Формат изображения не поддерживается браузером.')); };
    image.src = url;
  });
}
async function encodeImage(image, maxSide, quality) {
  const scale = Math.min(1, maxSide / Math.max(image.width, image.height));
  const width = Math.max(1, Math.round(image.width * scale)), height = Math.max(1, Math.round(image.height * scale));
  const canvas = document.createElement('canvas'); canvas.width = width; canvas.height = height;
  const context = canvas.getContext('2d'); if (!context) throw new Error('Нет поддержки Canvas.');
  context.fillStyle = '#ffffff'; context.fillRect(0, 0, width, height); context.drawImage(image, 0, 0, width, height);
  const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', quality));
  if (!blob) throw new Error('Не удалось обработать изображение.');
  return 'data:image/jpeg;base64,' + bytesBase64(new Uint8Array(await blob.arrayBuffer()));
}
async function prepareRemoteImage(file) {
  const image = await decodeImage(file);
  try {
    let best = '';
    for (const [side, quality] of [[1600, .82], [1280, .78], [1024, .72], [800, .65]]) {
      const dataUrl = await encodeImage(image, side, quality);
      if (!best || dataUrl.length < best.length) best = dataUrl;
      if (dataUrl.length <= 280000) break;
    }
    if (best.length > 420000) throw new Error('Изображение слишком большое после сжатия. Выберите меньшее.');
    return { type: 'file', filename: file.name.replace(/\.[^.]+$/, '') + '.jpg', mime: 'image/jpeg', url: best };
  } finally { image.close?.(); }
}
async function prepareRemoteText(file) {
  if (file.size > MAX_TEXT_BYTES) throw new Error('Текстовый файл больше 2 МБ.');
  const value = await file.text();
  if (value.includes('\0')) throw new Error('Файл содержит двоичные данные.');
  if (value.length > 120000) throw new Error('Текст слишком длинный для удалённой отправки (до 120 000 символов).');
  return { type: 'file', filename: file.name, mime: 'text/plain', url: 'data:text/plain;base64,' + bytesBase64(new TextEncoder().encode(value)) };
}
async function prepareRemoteFiles(files, model, overview=state.overview) {
  if (!model)throw Error('Выберите модель.');
  if (!overview?.capabilities?.attachments) throw new Error('Обновите Enki на этом компьютере: текущая версия не принимает вложения из Web.');
  const info = availableModels(overview).find(item => item.providerID === model.providerID && item.modelID === model.modelID);
  if (files.some(file => remoteFileKind(file) === 'image') && !info?.vision)
    throw new Error(`Модель ${info?.name || model.modelID} не принимает изображения. Выберите модель с поддержкой изображений.`);
  const parts = []; let total = 0;
  for (const file of files) {
    const kind = remoteFileKind(file);
    if(state.preparingFiles)$('dictation-status').textContent = `Подготавливаю: ${file.name}`;
    let part;
    try { part = kind === 'image' ? await prepareRemoteImage(file) : await prepareRemoteText(file); }
    catch (error) { throw new Error(`Не удалось подготовить «${file.name}»: ${error.message}`); }
    total += part.url.length;
    if (total > REMOTE_PAYLOAD_BUDGET) throw new Error('Вложения слишком большие для одной отправки. Уберите часть файлов.');
    parts.push(part);
  }
  return parts;
}
function openHistoryImage(message,part) {
  if(!state.overview?.capabilities?.remoteImages)return toast('Для просмотра отправленных изображений обновите Enki на компьютере до 2.0.319 или новее.',true);
  if(!state.connected || !currentDevice()?.online)return toast('Для загрузки изображения компьютер должен быть на связи.',true);
  const scope={device:state.deviceId,session:state.sessionId,message,part:part.id};
  void imageViewer.open(part.filename,signal=>loadRemoteImage(api,scope,signal));
}
function savePendingFiles() { const key = fileKey(); if (key) state.fileDrafts.set(key, state.pendingFiles); renderAttachments(); }
function fileKey() { return state.sessionId ? draftKey(state.deviceId, state.sessionId) : null; }
function addPendingFiles(fileList) {
  if (!state.sessionId) return;
  if (!state.overview?.capabilities?.attachments) return toast('Обновите Enki на этом компьютере: текущая версия не принимает вложения из Web.', true);
  const existing = state.pendingFiles || [], accepted = [];
  for (const file of fileList) {
    const kind = remoteFileKind(file);
    if (kind === 'unsupported') { toast(`Поддерживаются изображения и текстовые файлы; «${file.name}» не выбран.`, true); continue; }
    if (kind === 'image' && file.size > MAX_IMAGE_BYTES) { toast(`Изображение «${file.name}» больше 25 МБ.`, true); continue; }
    if (kind === 'text' && file.size > MAX_TEXT_BYTES) { toast(`Текстовый файл «${file.name}» больше 2 МБ.`, true); continue; }
    if (existing.some(entry => entry.file.name === file.name && entry.file.size === file.size && entry.file.lastModified === file.lastModified)
        || accepted.some(entry => entry.file.name === file.name && entry.file.size === file.size && entry.file.lastModified === file.lastModified)) continue;
    if (existing.length + accepted.length >= MAX_REMOTE_FILES) { toast(`Можно прикрепить не больше ${MAX_REMOTE_FILES} файлов.`, true); break; }
    accepted.push({ id: crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`, file, kind,
      preview: kind === 'image' ? URL.createObjectURL(file) : null });
  }
  if (!accepted.length) return;
  state.pendingFiles = [...existing, ...accepted]; savePendingFiles();
}
function removePendingFile(id) {
  const entry = (state.pendingFiles || []).find(item => item.id === id);
  if (entry?.preview) URL.revokeObjectURL(entry.preview);
  state.pendingFiles = (state.pendingFiles || []).filter(item => item.id !== id); savePendingFiles();
}
function renderAttachments() {
  const root = $('attachments'), list = state.pendingFiles || []; root.replaceChildren(); root.hidden = !list.length;
  for (const entry of list) {
    const chip = el('div', 'attachment-chip');
    const content=entry.preview?button('',()=>void imageViewer.open(entry.file.name,entry.preview)):el('span');
    content.className=entry.preview?'attachment-preview':'attachment-description';
    if(entry.preview) {
      content.setAttribute('aria-label',`Открыть вложение: ${entry.file.name}`);
      const image=el('img');image.alt='';image.src=entry.preview;content.append(image);
    } else content.append(el('span','attachment-file-icon',entry.kind==='image'?'🖼':'T'));
    content.append(el('span', 'attachment-name', entry.file.name), el('span', 'attachment-size', formatBytes(entry.file.size)));
    chip.append(content);
    const remove = button('×', () => removePendingFile(entry.id)); remove.className = 'attachment-remove'; remove.setAttribute('aria-label', `Убрать ${entry.file.name}`);
    chip.append(remove); root.append(chip);
  }
  renderComposerAction();
}

$('attach').addEventListener('click', () => {
  if (!state.sessionId) return;
  if (!state.overview?.capabilities?.attachments) return toast('Обновите Enki на этом компьютере: текущая версия не принимает вложения из Web.', true);
  $('file-input').click();
});
$('camera').onclick=()=>$('camera-input').click();
$('camera-input').onchange=e=>{addPendingFiles([...e.target.files]);e.target.value='';};
$('file-input').addEventListener('change', event => { addPendingFiles([...event.target.files || []]); event.target.value = ''; });
$('prompt').addEventListener('paste', event => {
  const images = [...(event.clipboardData?.files || [])].filter(file => file.type.startsWith('image/'));
  if (!images.length) return; event.preventDefault(); addPendingFiles(images);
});

const stopReading=mobileSpeech(copyText);
const loadLimits=limits({api,model:selectModel});
fieldTools($('queue-edit-text'),{files:queueFiles});
for(const id of ['schedule-prompt','schedule-title','session-search','new-project-name','move-project-name'])fieldTools($(id));
fieldTools($('new-prompt'),{files:firstFiles,scope:()=>$('new-device').value});
$('new-device').addEventListener('change',()=>{firstFiles.length=0;$('new-prompt').dispatchEvent(new Event('enki-files'));});
$('dictate').addEventListener('click',e=>{if(fieldBusy()){e.stopImmediatePropagation();toast('Завершите запись в другом поле.',true);}},true);
const dictation = new WebDictation({
  button:$('dictate'), panel:$('dictation-view'), path:$('dictation-wave'), preview:$('dictation-preview'), status:$('dictation-status'),
  getScope:fileKey,
  getDraft:key => key === fileKey() ? $('prompt').value : sessionStorage.getItem(key) || '',
  saveDraft:(key,text) => { sessionStorage.setItem(key,text); if(key === fileKey()) { $('prompt').value=text;resizeComposer(); } },
  onBusy:(busy,recorder) => { state.dictationPending=busy;state.recorder=recorder;if(busy || recorder){signalPlayer.silence();stopReading();}renderSignalSettings();renderAvailability(); }, notify:toast,
});

let primaryIntent=null;
$('primary-action').addEventListener('pointerdown',()=>{primaryIntent=composerIntent();});
$('primary-action').addEventListener('pointercancel',()=>{primaryIntent=null;});
$('primary-action').addEventListener('keydown',event=>{if(event.key==='Enter' || event.key===' ')primaryIntent=composerIntent();});
$('composer').addEventListener('submit',event=>{event.preventDefault();const intent=primaryIntent;primaryIntent=null;void submitDraft('primary',intent);});
let correctionIntent=null;
$('correct-now').addEventListener('pointerdown',()=>{correctionIntent=composerIntent('steer');});
$('correct-now').addEventListener('pointercancel',()=>{correctionIntent=null;});
$('correct-now').addEventListener('keydown',event=>{if(event.key==='Enter' || event.key===' ')correctionIntent=composerIntent('steer');});
$('correct-now').addEventListener('click',()=>{const intent=correctionIntent;correctionIntent=null;void submitDraft('steer',intent);});
$('prompt').addEventListener('keydown',event=>{
  if(event.key==='Enter' && (event.ctrlKey || event.metaKey) && !event.isComposing){event.preventDefault();void submitDraft('steer');}
});
async function submitDraft(requested, expected) {
  const view=composerState(), action=requested==='steer'?'steer':view.action;
  const intent=composerIntent(action);
  if(expected && !sameComposerIntent(expected,intent))return toast('Действие изменилось. Проверьте кнопку перед повторным нажатием.',true);
  if(view.disabled || action==='steer' && (!view.correction || view.correctionDisabled))return;
  const device = state.deviceId, session = state.sessionId, key = draftKey(device, session);
  if(action==='stop'){await command('stop',{},session);return;}
  if(action!=='steer' && !$('gpu-choice').hidden && $('gpu-choice').dataset.model===$('model').value)return toast('Сначала выберите модель или дождитесь переключения.',true);
  const original = $('prompt').value, text = original.trim(), model = selectModel();
  const originalFiles = state.pendingFiles || [];
  if ((!text && !originalFiles.length) || !model) return toast(!model ? 'Нет доступной модели' : 'Введите задание или прикрепите файл', true);
  let attachments = [];
  if (originalFiles.length) {
    state.preparingFiles = true; renderAvailability();
    try { attachments = await prepareRemoteFiles(originalFiles.map(entry => entry.file), model); }
    catch (error) {
      state.preparingFiles = false; if ($('dictation-status').textContent.startsWith('Подготавливаю')) $('dictation-status').textContent = ''; renderAvailability();
      return toast(error.message, true);
    }
    state.preparingFiles = false; if ($('dictation-status').textContent.startsWith('Подготавливаю')) $('dictation-status').textContent = ''; renderAvailability();
    if (state.deviceId !== device || state.sessionId !== session) return toast('Чат изменён. Вложения не отправлены.', true);
    const now=composerState();
    if (!sameComposerIntent(intent,composerIntent(action==='steer'?'steer':now.action)) || now.disabled || action==='steer' && (!now.correction || now.correctionDisabled)) {
      return toast('Статус изменился. Черновик сохранён — проверьте чат перед отправкой.', true);
    }
  }
  const field = action==='steer'?'steerText':action==='queue'?'queueText':'text';
  const result = await command('prompt', { [field]:text, ...(attachments.length ? { attachments } : {}), model, ...(action!=='send' ? {turn:intent.turn} : {}) }, session);
  if (result) {
    if (state.deviceId === device && state.sessionId === session) {
      if ($('prompt').value === original) { $('prompt').value = ''; renderActivity(); resizeComposer(); }
      if (state.pendingFiles === originalFiles) {
        for (const entry of state.pendingFiles) if (entry.preview) URL.revokeObjectURL(entry.preview);
        state.pendingFiles = []; state.fileDrafts.delete(key); renderAttachments();
      }
    }
    if (sessionStorage.getItem(key) === original) sessionStorage.removeItem(key);
  }
}
// The displayed device executes the chat. Residency and select-only tickets
// belong to the Hub, not to the browser, and never submit a draft.
async function gpuRequest(path,body){
  const r=await fetch('/api/model-services/'+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(10000)});
  if(!r.ok)throw Error('Hub не подтвердил состояние видеокарты.');return r.json();
}
let switchingGpu=false;
let gpuFailure=null;
async function observeGpu(){
  const box=$('gpu-choice'),model=selectModel(),selection=state.selection,key=$('model').value;
  const current=()=>state.selection===selection&&key===$('model').value;
  if(switchingGpu||document.hidden)return;
  if(!state.sessionId||!model||!['local-qwen','local-glimmer','local-qwen4'].includes(model.providerID)||statusFor(state.sessionId)!=='idle'){box.hidden=true;return;}
  try{
    const s=await gpuRequest('inspect',{...model,agent:'pi'});
    if(!current()||switchingGpu)return;
    if(s.ready&&s.active_model===model.modelID){gpuFailure=null;box.hidden=true;return;}
    const active=availableModels().find(m=>m.modelID===s.active_model&&['local-qwen','local-glimmer','local-qwen4'].includes(m.providerID));
    const name=s.active_model==='comfyui'?'ComfyUI · изображения':active?.name||s.active_model||'переключение';
    const failed=s.phase==='failed'||(gpuFailure?.selection===selection&&gpuFailure.key===key);
    const wanted=$('model').selectedOptions[0]?.textContent||model.modelID;
    const label=failed?`Не удалось загрузить ${wanted}. ${s.active_model?'Сейчас на GPU: '+name+'. ':''}Повторите загрузку или выберите другую модель.`:
      s.phase==='unloaded'?`Модель выгружена. Загрузить ${wanted}?`:
      s.ready?`Сейчас на GPU: ${name}. Загрузить ${wanted}?`:'Подготовка GPU: '+(s.target_model||name);
    box.classList.toggle('gpu-failed',!!failed);
    if(!box.hidden&&box.dataset.model===key&&box.dataset.label===label)return;
    box.dataset.model=key;box.dataset.label=label;box.hidden=false;box.replaceChildren(el('div','',label));
    if(s.ready||s.phase==='failed'||s.phase==='unloaded')box.append(button(failed?'Повторить загрузку':'Да, загрузить',async()=>{
      if(!current()||switchingGpu)return;
      switchingGpu=true;gpuFailure=null;let ticket;
      try{
        box.replaceChildren(el('div','','Ожидаем освобождение GPU и загрузку…'));
        let r=await gpuRequest('prepare',{...model,agent:'pi',mode:'select',requestKey:crypto.randomUUID()});
        const until=Date.now()+32*60000;
        for(;;){
          if(!r.operation_id||(ticket&&ticket!==r.operation_id)||r.target_model!==model.modelID||r.phase==='failed'||r.error)throw Error(r.error||'Hub не подтвердил загрузку.');
          ticket=r.operation_id;
          if(!current())return;
          if(r.ready&&r.phase==='ready'&&r.active_model===model.modelID){ticket=null;return;}
          if(Date.now()>until)throw Error('Время ожидания истекло.');
          await new Promise(resolve=>setTimeout(resolve,1200));if(!current())return;
          r=await gpuRequest('status',{ticket});
        }
      }catch{if(current())gpuFailure={selection,key};}
      finally{if(ticket)await gpuRequest('release',{ticket}).catch(()=>{});switchingGpu=false;box.hidden=true;void observeGpu();}
    }));
    if(active&&s.ready)box.append(button('Перейти на '+active.name,()=>{if(current()){$('model').value=active.providerID+'\n'+active.modelID;$('model').dispatchEvent(new Event('change'));}}));
    box.append(button('Нет, выбрать другую',()=>{if(current()){$('model').focus();try{$('model').showPicker?.();}catch{ /* native picker remains available */ }}}));
  }catch{if(current()&&!switchingGpu)box.hidden=true;}
}
async function gpuTick(){try{await observeGpu();}finally{setTimeout(gpuTick,3500);}}
void gpuTick();
$('model').addEventListener('change', async () => {
  $('gpu-choice').hidden=true;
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
function resizeComposer() { const area = $('prompt'); area.style.height = 'auto'; area.style.height = Math.min(180, area.scrollHeight) + 'px'; renderComposerAction(); }
$('prompt').addEventListener('input', () => { if (state.sessionId) sessionStorage.setItem(draftKey(state.deviceId, state.sessionId), $('prompt').value); resizeComposer(); });
$('project-filter').addEventListener('change', renderSessionResults);
$('device-select').addEventListener('change', () => void chooseDevice($('device-select').value));
$('session-search').addEventListener('input', renderSessionResults);

async function refreshApp() {
  if (state.preparingFiles || state.dictationPending || state.recorder || state.busy.size) {
    toast('Дождитесь завершения записи, подготовки или отправки.', true); return;
  }
  const hasFiles = [...state.fileDrafts.values()].some(files => files.length);
  const hasQuestionInput = [...$('alerts').querySelectorAll('textarea, input')].some(input => input.type === 'checkbox' || input.type === 'radio' ? input.checked : !!input.value.trim());
  if ((hasFiles || hasQuestionInput) && !confirm('При обновлении несохранённые вложения и незавершённый ответ на вопрос будут потеряны. Продолжить?')) return;
  try {
    const response = await fetch('/health', { cache: 'no-store', signal: AbortSignal.timeout(8000) });
    if (!response.ok || (await response.json()).service !== 'enki-hub') throw Error('offline');
    if ('serviceWorker' in navigator) {
      const registration = await navigator.serviceWorker.getRegistration();
      if (registration) await registration.update();
    }
    location.reload();
  } catch { toast('Не удалось связаться с Hub. Приложение не обновлено.', true); }
}

document.addEventListener('click', event => {
  const target = event.target.closest('[data-action],[data-filter]');
  if (target?.dataset.filter) {
    state.sessionFilter = target.dataset.filter;
    document.querySelectorAll('.filter').forEach(node => node.classList.toggle('selected', node === target));
    renderSessionResults(); return;
  }
  const action = target?.dataset.action;
  if (action === 'devices') openDrawer($('devices-dialog'));
  if (action === 'close-devices') $('devices-dialog').close();
  if (action === 'open-menu') openDrawer($('workspace-drawer'));
  if (action === 'close-menu') $('workspace-drawer').close();
  if (action === 'refresh-app') void refreshApp();
  if (['sessions', 'new', 'new-project', 'move', 'settings', 'signals'].includes(action) && $('workspace-drawer').open) $('workspace-drawer').close();
  if (action === 'sessions') openSessions();
  if (action === 'close-sessions') $('sessions-dialog').close();
  if (action === 'new') openNew();
  if (action === 'new-project') openNew('new');
  if (action === 'move') projectForms.openMove();
  if (action === 'close-move') $('move-dialog').close();
  if (action === 'close-new') $('new-dialog').close();
  if (action === 'install') { $('settings-dialog').close(); void installApp(); }
  if (action === 'close-install') $('install-dialog').close();
  if (action === 'refresh') requestSync();
  if (action === 'settings') { $('settings-dialog').showModal(); renderSettings(); }
  if (action === 'close-settings') $('settings-dialog').close();
  if (action === 'signals') {renderSignalSettings();$('signals-dialog').showModal();}
  if (action === 'close-signals') $('signals-dialog').close();
  if (action === 'context') {renderContextMeter();$('context-dialog').showModal();void loadLimits();$('context-meter').setAttribute('aria-expanded','true');}
  if (action === 'close-context') $('context-dialog').close();
  if (action === 'close-image') imageViewer.close();
  if (action === 'stop') void command('stop', {});
});

$('workspace-drawer').addEventListener('close', () => document.querySelector('.menu-toggle').setAttribute('aria-expanded', 'false'));
$('context-dialog').addEventListener('close',()=>$('context-meter').setAttribute('aria-expanded','false'));
for (const id of ['sessions-dialog', 'new-dialog', 'settings-dialog', 'install-dialog', 'context-dialog', 'image-dialog', 'signals-dialog', 'move-dialog'])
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
  const alternate = location.port === '8443';
  const browserUrl = alternate ? `${location.protocol}//${location.hostname}:8444/remote` : `${location.origin}/remote`;
  const steps = el('ol', 'install-steps');
  if (/Android/i.test(navigator.userAgent)) {
    for (const text of ['Скачайте сертификат ЦС Hub и откройте его.', 'В установщике сертификатов выберите «Сертификат ЦС» / «CA certificate». Не выбирайте «VPN и приложения» и «Wi‑Fi»: им нужен личный сертификат с закрытым ключом.', 'Подтвердите установку. Закрытый ключ для публичного сертификата ЦС не нужен и никуда не передаётся.', `Откройте ${browserUrl}, затем выберите в меню браузера «Установить приложение».`]) steps.append(el('li', '', text));
  } else if (/iPhone|iPad|iPod/i.test(navigator.userAgent)) {
    for (const text of ['Скачайте сертификат ЦС Hub и откройте его.', 'Настройки → Загруженный профиль → Установить.', 'Настройки → Основные → Об этом устройстве → Доверие сертификатам: включите Enki Hub Local CA.', `Откройте ${browserUrl} в Safari → Поделиться → На экран “Домой”.`]) steps.append(el('li', '', text));
  } else {
    for (const text of ['Скачайте сертификат ЦС Hub.', 'Добавьте его в доверенные корневые центры сертификации (Windows) или в связку «Система» с «Доверять всегда» (macOS).', `Закройте и снова откройте браузер, затем откройте ${browserUrl}.`, 'Нажмите ⬇ или выберите «Установить Enki» в меню браузера.']) steps.append(el('li', '', text));
  }
  root.append(el('p', '', 'Для установки PWA и микрофона система должна доверять HTTPS. Нужен публичный сертификат ЦС; закрытый ключ не скачивается. Простого продолжения после предупреждения браузера недостаточно.'), steps);
  const certificate = el('a', 'certificate-link', 'Скачать публичный сертификат ЦС Hub'); certificate.href = '/remote-certificate.crt'; certificate.download = 'enki-hub-ca.crt'; root.append(certificate);
  if (alternate) {
    const link = el('a', 'certificate-link', 'Открыть защищённый адрес для браузера'); link.href = browserUrl;
    root.append(el('p', 'fingerprint', browserUrl), link);
  }
  const fingerprint = el('p', 'fingerprint', 'Вычисляю SHA-256 сертификата…'); root.append(fingerprint);
  fetch('/remote-certificate.crt').then(response => { if (!response.ok) throw Error('cert'); return response.arrayBuffer(); })
    .then(bytes => crypto.subtle.digest('SHA-256', bytes)).then(hash => {
      fingerprint.textContent = 'SHA-256: ' + [...new Uint8Array(hash)].map(byte => byte.toString(16).padStart(2, '0').toUpperCase()).join(':');
    }).catch(() => { if (fingerprint.isConnected) fingerprint.textContent = 'Не удалось получить отпечаток сертификата.'; });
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
  if (state.connected && currentDevice()?.online) $('connection').title = 'Панель Enki · на связи · обновлено ' + new Date().toLocaleTimeString('ru-RU');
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
