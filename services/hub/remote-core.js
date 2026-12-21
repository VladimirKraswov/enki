/* Shared Remote state and safe DOM primitives. No transport, timers or mutations of Runtime. */
export const $ = id => document.getElementById(id);
export const state = {
  devices: [], deviceId: null, sessionId: null, overview: null, detail: null,
  signatures: {}, openTools: new Set(), busy: new Set(), connected: false,
  sessionFilter: 'all', recorder: null, chunks: [], recordingTimer: null, toastTimer: null,
  selection: 0, syncing: false, syncAgain: false, syncTimer: null, installError: '',
  revision: 0, detailRevision: null, detailStale: false, longPoll: false, knownActive: new Set(),
  pendingFiles: [], fileDrafts: new Map(), preparingFiles: false,
};
export function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
export function button(label, action, primary = false) {
  const node = el('button', primary ? 'primary' : 'secondary', label);
  node.type = 'button'; node.addEventListener('click', action); return node;
}
export function toast(message, error = false) {
  const node = $('toast'); node.textContent = message;
  node.className = error ? 'show error' : 'show';
  clearTimeout(state.toastTimer); state.toastTimer = setTimeout(() => node.className = '', 4500);
}
export const draftKey = (device, session) => 'enki.remote.draft.v2.' + JSON.stringify([device, session]);
export const currentDevice = () => state.devices.find(device => device.id === state.deviceId);
export const currentSession = () => state.overview?.sessions?.find(session => session.id === state.sessionId);
