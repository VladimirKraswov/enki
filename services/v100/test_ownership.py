import unittest
import urllib.error
from unittest.mock import patch, Mock
import ownership as owner


class ColdSwitch(unittest.TestCase):
    def setUp(self):
        self.gate = {'open': True, 'idle': True}
        self.running = False
        self.memory = 69000
        self.actions = []
        def request(url, body=None, timeout=10):
            if url == owner.IMAGE+'/gpu-switch/gate':
                if body:
                    action = body['action']
                    self.actions.append(action)
                    if action in ('close','open'):
                        self.gate['open'] = action == 'open'
                return dict(self.gate)
            if url == owner.LLM+'/v1/models':
                if not self.running:
                    raise urllib.error.URLError(ConnectionRefusedError())
                return {'data':[{'asleep':False,'status':{'value':'loaded'}}]}
            raise AssertionError('unexpected request')
        def start(args, **kw):
            self.assertEqual(args[-2:], ['start','lapilli.service'])
            self.assertFalse(self.gate['open'])
            self.assertTrue(self.gate['idle'])
            self.assertEqual(self.actions,['close','offload'])
            self.running=True
        self.start=Mock(side_effect=start)
        for p in [patch.object(owner,'cad_running',return_value=False),patch.object(owner,'call',request),patch.object(owner,'IMAGE_OWNER',Mock()),
                  patch.object(owner,'stopped',return_value=True),patch.object(owner.subprocess,'run',self.start),
                  patch.object(owner,'gpu',return_value={'used_mib':200}),patch.object(owner,'ram',lambda:{'available_mib':self.memory,'total_mib':96000})]:
            p.start();self.addCleanup(p.stop)

    def test_inspect_is_passive_then_explicit_cold_start(self):
        self.assertEqual(owner.status()['mode'],'image')
        self.assertEqual(owner.switch('image')['mode'],'image')
        self.start.assert_not_called()
        self.assertEqual(owner.switch('llm')['mode'],'llm')
        self.start.assert_called_once()

    def test_cad_handoff_and_passive_idle(self):
        self.assertEqual(owner.status()['mode'],'image')
        request = owner.call
        live = False
        asleep = False
        def control(action):
            nonlocal live
            self.assertFalse(self.gate['open'])
            live = action == 'start'
        def api(url,*args,**kwargs):
            if url == owner.CAD_API+'/props': return {'is_sleeping':asleep}
            if url == owner.CAD_API+'/v1/models':return {'data':[{'id':'cad-engineer'}]}
            return request(url,*args,**kwargs)
        with patch.object(owner,'call',api), patch.object(owner,'cad_control',side_effect=control) as ctl, patch.object(owner,'cad_running',lambda:live):
            self.assertEqual(owner.switch('cad')['mode'],'cad')
            self.assertTrue(live)
            asleep = True
            self.assertEqual(owner.status()['mode'],'cad-idle')
            ctl.assert_called_once_with('start')
            self.assertEqual(owner.switch('image')['mode'],'image')
            self.assertFalse(live)
            self.start.assert_not_called()

    def test_refusal_restores_images(self):
        self.memory=20000
        with self.assertRaisesRegex(RuntimeError,'RAM'):
            owner.switch('llm')
        self.assertTrue(self.gate['open']);self.start.assert_not_called()

    def test_live_unreachable_engine_not_treated_as_stopped(self):
        with patch.object(owner,'stopped',return_value=False),self.assertRaises(urllib.error.URLError):
            owner.switch('llm')
        self.assertTrue(self.gate['open']);self.start.assert_not_called()
