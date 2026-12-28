import importlib.util
import io
import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

spec = importlib.util.spec_from_file_location('grok', Path(__file__).parents[1] / 'grok.py')
grok = importlib.util.module_from_spec(spec)
spec.loader.exec_module(grok)


class GrokTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        service = SimpleNamespace(credentials=lambda: {'hub-grok': {'key': 'relay'}})
        self.gateway = grok.Grok(Path(temp.name), service, RuntimeError)
        self.gateway.file.write_text(json.dumps(dict(client_id='sample', refresh='old', expires=0)))
        self.gateway.file.chmod(0o600)
        self.gateway.open = Mock(side_effect=[io.BytesIO(b'{"access_token":"access","refresh_token":"new"}'), io.BytesIO(b'data: ok\n\n')])

    def handler(self, model='grok-4.7'):
        raw = json.dumps(dict(model=model, stream=True, store=True)).encode()
        return Mock(command='POST', path='/api/grok/v1/responses', rfile=io.BytesIO(raw), wfile=io.BytesIO(),
                    headers={'Content-Length': str(len(raw)), 'Authorization': 'Bearer relay'})

    def test_rotate_once_and_forward_only_fixed_endpoint(self):
        h = self.handler()
        self.gateway.handle(h)
        self.assertEqual(h.wfile.getvalue(), b'data: ok\n\n')
        self.assertEqual(self.gateway.token(), 'access')
        self.assertEqual(json.loads(self.gateway.file.read_bytes())['refresh'], 'new')
        self.assertEqual(self.gateway.open.call_count, 2)
        request = self.gateway.open.call_args.args[0]
        self.assertEqual(request.full_url, 'https://api.x.ai/v1/responses')
        self.assertEqual(request.headers['Authorization'], 'Bearer access')
        self.assertFalse(json.loads(request.data)['store'])

    def test_no_auth_or_unknown_route_or_model(self):
        for h, code in [(self.handler(), 401), (self.handler(), 404), (self.handler('other'), 400)]:
            if code == 401:
                h.headers.pop('Authorization')
            if code == 404:
                h.path += '?url=other'
            with self.assertRaises(RuntimeError) as exc:
                self.gateway.handle(h)
            self.assertEqual(exc.exception.args[0], code)
        self.gateway.open.assert_not_called()
