import { randomUUID } from 'node:crypto';

function originOf(raw) {
  try {
    const url = new URL(raw);
    if (url.username || url.password) return;
    if (url.protocol === 'https:' || (url.protocol === 'http:' && ['127.0.0.1','localhost','[::1]'].includes(url.hostname))) return url.origin;
  } catch { /* Invalid or non-web URL. */ }
}

// Observe only a main-frame Basic challenge at the requested origin. No
// headers, redirect targets, realms or secrets are returned to the caller.
export async function observeBasicAuth(page, url, navigate) {
  const origin = originOf(url);
  if (!origin) return { result: await navigate() };
  let challenge;
  const observe = response => {
    if (response.status() !== 401 || originOf(response.url()) !== origin
      || !/^\s*Basic(?:\s|$)/i.test(response.headers()['www-authenticate'] ?? '')) return;
    try { if (response.request().isNavigationRequest() && response.frame() === page.mainFrame()) challenge = {id:randomUUID(), url, origin, page, expires:Date.now()+180000}; } catch {}
  };
  page.on('response', observe);
  try {
    const result = await navigate();
    return {result, challenge};
  } finally { page.off('response', observe); }
}

// Credentials are held for one explicitly requested navigation only. Chromium
// owns its in-memory auth cache; no authorization headers are injected by Enki.
export async function answerBasicAuth(challenge, username, password, current) {
  const {page, origin, url} = challenge;
  const cdp = await page.context().newCDPSession(page);
  let supplied = false;
  cdp.on('Fetch.requestPaused', ({requestId}) => { void cdp.send('Fetch.continueRequest',{requestId}).catch(() => {}); });
  cdp.on('Fetch.authRequired', event => {
    const auth = event.authChallenge;
    const allowed = !supplied && current() && event.resourceType === 'Document' && event.frameId === mainFrame
      && auth.source === 'Server' && auth.scheme.toLowerCase() === 'basic'
      && originOf(auth.origin) === origin && originOf(event.request.url) === origin;
    if (allowed) supplied = true;
    const authChallengeResponse = allowed ? {response:'ProvideCredentials',username,password} : {response:'CancelAuth'};
    void cdp.send('Fetch.continueWithAuth',{requestId:event.requestId,authChallengeResponse}).catch(() => {});
  });
  let mainFrame;
  try {
    mainFrame = (await cdp.send('Page.getFrameTree')).frameTree.frame.id;
    await cdp.send('Fetch.enable',{handleAuthRequests:true});
    if (!current()) return false;
    const response = await page.goto(url,{waitUntil:'commit',timeout:12000});
    return !!response && response.status() !== 401;
  } catch { return false; }
  finally { await cdp.detach().catch(() => {}); }
}
