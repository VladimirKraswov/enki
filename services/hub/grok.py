"""One subscription owner. No OAuth grants in the catalog or device credentials."""
import hmac
import json
import os
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


class Grok:
    models = ('grok-4.3', 'grok-4.5', 'grok-4.6', 'grok-4.7')

    def __init__(self, root, services, fault):
        self.file = root / 'grok-oauth.json'
        self.services = services
        self.fault = fault
        self.lock = threading.Lock()
        self.slots = threading.BoundedSemaphore(6)
        self.open = urllib.request.build_opener(NoRedirect()).open

    def token(self):
        with self.lock:
            if self.file.is_symlink() or self.file.stat().st_mode & 0o077:
                raise ValueError('unsafe permissions')
            grant = json.loads(self.file.read_bytes())
            if grant['expires'] <= (time.time() + 30) * 1000:
                data = urllib.parse.urlencode(dict(grant_type='refresh_token', client_id=grant['client_id'],
                                                   refresh_token=grant['refresh'])).encode()
                with self.open('https://auth.x.ai/oauth2/token', data=data, timeout=15) as response:
                    body = json.loads(response.read(65536))
                if not body.get('access_token'):
                    raise ValueError('invalid response')
                grant.update(access=body['access_token'], refresh=body.get('refresh_token') or grant['refresh'],
                             expires=(time.time() + int(body.get('expires_in', 3600)) - 60) * 1000)
                with tempfile.NamedTemporaryFile(dir=self.file.parent, delete=False) as tmp:
                    tmp.write(json.dumps(grant).encode())
                    tmp.flush()
                    os.fsync(tmp.fileno())
                os.replace(tmp.name, self.file)
            return grant['access']

    def usage(self):
        # CLI credits are a subscription period, not per-request rate limits.
        request = urllib.request.Request('https://cli-chat-proxy.grok.com/v1/billing?format=credits',
            headers={'Authorization': 'Bearer ' + self.token(), 'Accept': 'application/json'})
        with self.open(request, timeout=9) as response:
            config = json.loads(response.read(262144))['config']
        period = config['currentPeriod']
        key = {'USAGE_PERIOD_TYPE_WEEKLY': 'limit7d', 'USAGE_PERIOD_TYPE_MONTHLY': 'monthTotal'}.get(period['type'])
        percent = config['creditUsagePercent']
        if not key or type(percent) not in (float, int) or not 0 <= percent <= 100:
            raise ValueError('Unsupported quota')
        from datetime import datetime
        end = period.get('end')
        if end is not None:
            date = datetime.fromisoformat(end.replace('Z', '+00:00'))
            end = date.isoformat() if date.tzinfo else None
        return {'usages': {key: {'usedRatio': percent / 100, 'resetAt': end}}}

    def handle(self, handler):
        handler.close_connection = True
        credential = self.services.credentials().get('hub-grok', {})
        key = credential.get('key')
        auth = handler.headers.get('Authorization', '')
        if not key or not hmac.compare_digest(auth.encode(), ('Bearer ' + key).encode()):
            raise self.fault(401, 'Нет доступа к Grok.')
        if handler.command == 'GET' and handler.path == '/api/grok/v1/usages':
            try:
                usage = self.usage()
            except Exception:
                raise self.fault(502, 'Grok не предоставил квоту подписки.') from None
            return handler.respond(200, usage)
        if handler.command == 'GET' and handler.path == '/api/grok/v1/models':
            return handler.respond(200, {'data': [{'id': mid} for mid in self.models]})
        if handler.command != 'POST' or handler.path != '/api/grok/v1/responses':
            raise self.fault(404, 'Неизвестный маршрут Grok.')
        size = handler.headers.get('Content-Length', '')
        if handler.headers.get('Transfer-Encoding') or not size.isdecimal() or not 0 < int(size) <= 32 << 20:
            raise self.fault(413, 'Проверьте размер запроса Grok.')
        if not self.slots.acquire(False):
            raise self.fault(429, 'Все потоки Grok заняты.')
        try:
            body = json.loads(handler.rfile.read(int(size)))
            if not isinstance(body, dict) or body.get('model') not in self.models or any(
                    not isinstance(t, dict) or t.get('type') != 'function' for t in body.get('tools', [])):
                raise self.fault(400, 'Неподдерживаемая модель или инструмент Grok.')
            body['store'] = False
            try:
                token = self.token()
            except Exception:
                raise self.fault(503, 'Не удалось обновить вход Grok на Hub.') from None
            request = urllib.request.Request('https://api.x.ai/v1/responses', data=json.dumps(body, ensure_ascii=False).encode(),
                                             headers={'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json'})
            try:
                response = self.open(request, timeout=180)
            except urllib.error.HTTPError as exc:
                exc.close()
                return handler.respond(exc.code if 400 <= exc.code < 600 else 502, {'error': {'message': f'Grok: HTTP {exc.code}'}})
            with response:
                handler.send_response(200)
                handler.send_header('Content-Type', 'text/event-stream' if body.get('stream') else 'application/json')
                handler.send_header('Cache-Control', 'no-store')
                handler.send_header('Connection', 'close')
                handler.end_headers()
                try:
                    while chunk := response.read1(65536):
                        handler.wfile.write(chunk)
                except OSError:
                    return  # Never replay an interrupted generation or append JSON to SSE.
        finally:
            self.slots.release()
