"""Private V100 adapter. Only the VM's existing gpu-switch owns lifecycle."""
from contextlib import contextmanager
import hmac
import json
import threading
import time
import uuid
from http.client import HTTPConnection
from pathlib import Path
from gateway import Handler, Refusal, Server

MODEL = 'qwen4-35b-a3b'
ENGINE = 'Qwen4-35B-A3B'
IMAGE = 'comfyui'
CAD = 'cad-engineer'
MODES = {MODEL:'llm', IMAGE:'image', CAD:'cad'}


def local(port, path, data=None):
    c = HTTPConnection('127.0.0.1', port, timeout=650 if data else 3)
    try:
        c.request('POST' if data else 'GET', path, json.dumps(data) if data else None,
                  {'Content-Type': 'application/json'})
        r = c.getresponse()
        if r.status != 200:
            raise RuntimeError('Local service unavailable')
        return json.loads(r.read(128 * 1024))
    finally:
        c.close()


def resident():
    s = local(8090, '/status')
    if s['mode'] in ('cad','cad-idle') and s['llm_asleep'] and not s['image']['open']:
        return CAD if s['mode']=='cad' else 'unloaded'
    if s['mode'] == 'image' and s['llm_asleep'] and s['image']['open']:
        return IMAGE
    if s['mode'] == 'llm' and s['llm_loaded'] and not s['llm_asleep'] and not s['image']['open']:
        m = local(8080, '/v1/models')['data'][0]
        if m['id'] == ENGINE and m['status']['value'] == 'loaded' and not m['asleep']:
            return MODEL
    return None


class Manager:
    models = {MODEL: {'agents': ['pi'], 'context_window': 1048576},
              CAD: {'agents': ['pi'], 'context_window': 32768}}

    @property
    def port(self):
        return self.route.port

    def __init__(self, control, inference):
        if min(len(control), len(inference)) < 32 or control == inference:
            raise ValueError('Separate credentials required')
        self.token, self.inference = control, inference
        self.lock = threading.RLock()
        self.active = 0
        self.route = threading.local()
        self.pending = self.failed = None
        self.operation = str(uuid.uuid4())
        self.started = time.monotonic()

    def snapshot(self):
        with self.lock:
            try:
                current = None if self.pending else resident()
            except Exception:
                current = None
            idle = current == 'unloaded'
            if idle:
                current = None
            failed = self.failed and self.failed != current
            phase = 'loading' if self.pending else 'failed' if failed or not current else 'ready'
            if idle and not failed:
                phase = 'unloaded'
            return dict(schema=1, operation_id=self.operation, phase=phase, ready=phase == 'ready',
                        active_model=current, target_model=self.pending or self.failed or current,
                        elapsed_seconds=round(time.monotonic()-self.started, 1), active_requests=self.active,
                        error='Switch failed' if phase == 'failed' else None, loader=None)

    def select(self, target, agent):
        if target not in MODES or agent != 'pi':
            raise Refusal(403, 'Unsupported selection')
        with self.lock:
            if self.pending or self.active:
                raise Refusal(409, 'GPU busy')
            self.failed = None
            if self.snapshot()['active_model'] == target:
                return self.snapshot()
            self.pending = target
            self.started = time.monotonic()
            self.operation = str(uuid.uuid4())
            threading.Thread(target=self.switch, args=(target,), daemon=True).start()
            return self.snapshot()

    def switch(self, target):
        ok = False
        try:
            local(8090, '/switch', {'mode': MODES[target]})
            ok = resident() == target
        except Exception:
            pass
        finally:
            with self.lock:
                self.failed = None if ok else target
                self.pending = None

    @contextmanager
    def lease(self, model, agent):
        with self.lock:
            if model not in self.models or agent != 'pi' or self.snapshot()['active_model'] != model:
                raise Refusal(409, 'Model is not resident. Select it explicitly in Enki.')
            self.route.port = 8082 if model == CAD else 8080
            self.active += 1
        try:
            yield
        finally:
            with self.lock:
                self.active -= 1
                del self.route.port


class PrivateHandler(Handler):
    def setup(self):
        super().setup()
        self.connection.settimeout(60)

    def allowed(self):
        control = self.path.startswith('/v1/model-control/')
        expected = self.server.manager.token if control else self.server.manager.inference
        if ((control and self.client_address[0] != '192.168.31.223') or
                not hmac.compare_digest(self.headers.get('Authorization', '').encode(), ('Bearer '+expected).encode())):
            self.close_connection = True
            self.json(403, {'error': 'Forbidden'})
            return False
        return True

    def do_GET(self):
        if not self.allowed():
            return
        if self.path in ('/v1/model-control/status', '/v1/model-control/catalog'):
            return super().do_GET()
        if self.path == '/v1/models':
            return self.json(200, {'object':'list','data':[{'id':MODEL,'context_length':1048576,'limit':{'output':65536}},
                {'id':CAD,'context_length':32768,'limit':{'output':8192}}]})
        self.json(404, {})

    def do_POST(self):
        if not self.allowed():
            return
        if self.path not in ('/v1/chat/completions','/v1/model-control/select'):
            self.close_connection = True
            return self.json(404, {})
        del self.headers['X-Ninfer-Agent']
        self.headers['X-Ninfer-Agent'] = 'pi'
        super().do_POST()

    def do_DELETE(self):
        self.close_connection = True
        self.json(405, {})

    def proxy(self, raw, watch_disconnect=False):
        body = json.loads(raw)
        if body['model'] == CAD:
            # Pin the adapter and the server's template, including for direct clients.
            for key in ('lora','adapters','chat_template','chat_template_kwargs'):
                body.pop(key,None)
        else:
            body['model'] = ENGINE
        del self.headers['Authorization']
        return super().proxy(json.dumps(body, ensure_ascii=False).encode(), watch_disconnect)


if __name__ == '__main__':
    root = Path('/etc/enki-v100')
    manager = Manager(*(root.joinpath(k).read_text().strip() for k in ('control','inference')))
    server = Server(('192.168.31.96', 8190), PrivateHandler)
    server.manager = manager
    server.serve_forever()
