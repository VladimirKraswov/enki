import unittest
from unittest.mock import patch
import enki_switch as api


class Ownership(unittest.TestCase):
    def test_never_wakes_on_inference(self):
        manager=api.Manager('a'*40,'b'*40)
        with patch.object(api,'resident',return_value=api.IMAGE), patch.object(api,'local') as call:
            with self.assertRaises(api.Refusal):
                with manager.lease(api.MODEL,'pi'):
                    self.fail('must not admit')
            call.assert_not_called()
            self.assertEqual(manager.snapshot()['active_model'],api.IMAGE)

    def test_active_stream_rejects_switch_and_failed_switch_can_be_retried(self):
        manager=api.Manager('a'*40,'b'*40)
        with patch.object(api,'resident',return_value=api.MODEL),patch.object(api,'local',side_effect=RuntimeError()):
            with manager.lease(api.MODEL,'pi'):
                with self.assertRaises(api.Refusal):manager.select(api.IMAGE,'pi')
            self.assertEqual(manager.active,0)
            manager.switch(api.IMAGE)
            self.assertEqual(manager.snapshot()['phase'],'failed')
            self.assertTrue(manager.select(api.MODEL,'pi')['ready'])

    def test_cad_route_is_exclusive_and_idle_does_not_wake(self):
        manager=api.Manager('a'*40,'b'*40)
        with patch.object(api,'resident',return_value=api.CAD):
            with manager.lease(api.CAD,'pi'):
                self.assertEqual(manager.port,8082)
                with self.assertRaises(api.Refusal):manager.select(api.MODEL,'pi')
            with self.assertRaises(api.Refusal),manager.lease(api.MODEL,'pi'):pass
        with patch.object(api,'local',return_value=dict(mode='cad-idle',llm_asleep=True,image={'open':False})) as call:
            self.assertEqual(manager.snapshot()['phase'],'unloaded')
            with self.assertRaises(api.Refusal),manager.lease(api.CAD,'pi'):pass
            self.assertTrue(all(c.args==(8090,'/status') for c in call.call_args_list))

    def test_identity_and_sleep_gate_required(self):
        with patch.object(api,'local',side_effect=[dict(mode='llm',llm_loaded=True,llm_asleep=False,image={'open':False}),{'data':[{'id':'wrong'}]}]):
            self.assertIsNone(api.resident())
        with patch.object(api,'local',return_value=dict(mode='image',llm_asleep=True,image={'open':True})):
            self.assertEqual(api.resident(),api.IMAGE)
