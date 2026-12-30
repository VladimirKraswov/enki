"""Stage the quota handler for the reviewed loopback Responses gateway. Does not restart it."""
from pathlib import Path
import hashlib
import subprocess

BASE = '8ec96a0e025f80f187de7564c906336176b537d04fd694138153a6e103088fd0'
ROUTE = '''  if (req.method === 'GET' && req.url === '/v1/usages') {
    if (!authorized(req)) return sendJson(res, 401, {error:'unauthorized'});
    if (UPSTREAM !== 'https://chatgpt.com/backend-api/codex') return sendJson(res, 503, {error:'unsupported'});
    res.setHeader('Cache-Control', 'no-store');
    try {
      const {usage} = await import('./usage.mjs');
      const data = await usage(async () => ({authorization:`Bearer ${await upstreamAuth()}`,
        ...(ACCOUNT_ID ? {'chatgpt-account-id':ACCOUNT_ID} : {})}), cancel.signal);
      if (data) return sendJson(res, 200, data);
    } catch { /* Never expose upstream errors or account data. */ }
    return sendJson(res, 502, {error:'quota unavailable'});
  }
'''


def stage(folder):
    src = folder / 'proxy.mjs'
    if src.is_symlink() or hashlib.sha256(src.read_bytes()).hexdigest() != BASE:
        raise RuntimeError('Review the installed gateway before changing it')
    text = src.read_text()
    marker = '  if (req.method === "GET" && req.url.startsWith("/v1/models")) {'
    if text.count(marker) != 1:
        raise RuntimeError('Gateway route changed')
    candidate = folder / 'proxy.quota.mjs'
    with candidate.open('x') as out:
        out.write(text.replace(marker, ROUTE + marker))
    for path in (candidate, folder / 'usage.mjs'):
        subprocess.run(['/usr/bin/node', '--check', str(path)], check=True)


if __name__ == '__main__':
    stage(Path('/opt/enki-codex'))
