import hashlib
import sys
import tempfile
import unittest
from unittest.mock import patch
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
import workshop as w


class Workshop(unittest.TestCase):
    def test_components(self):
        rows=w.component_lookup('')
        self.assertEqual(len(rows),17)
        self.assertEqual(len({r['id'] for r in rows}),len(rows))
        self.assertTrue(all(r['source'].startswith('https://') and r['scope'] for r in rows))
        self.assertEqual(w.component_lookup('bearing 608')[0]['mm'],dict(bore=8,diameter=22,width=7))
        self.assertEqual(w.component_lookup('4090')[0]['mm']['length'],304)
        self.assertEqual(w.component_lookup('fan 120')[0]['mm']['pitch'],105)
        self.assertEqual(w.component_lookup('JST')[0]['mm']['pitch'],2.5)
        self.assertEqual(w.component_lookup('M4')[0]['mm']['head_max'],7)
        self.assertEqual(w.component_lookup('unknown'),[])

    def test_analytic_limits(self):
        result=w.beam_check(100,20,10,100,200000,240,2,1)
        self.assertAlmostEqual(result['stress_mpa'],30)
        self.assertAlmostEqual(result['deflection_mm'],.1)
        self.assertTrue(result['passes_screen'])
        self.assertFalse(w.beam_check(100,20,10,1000,200000,240,2,1)['passes_screen'])
        self.assertEqual(w.thermal_check(100,20,30,1.2,1000,.1,60)['estimated_hotspot_c'],40)
        with self.assertRaises(ValueError):w.thermal_check(100,20,0,1.2,1000,.1,60)
        report=w.manufacturing_check(10,10.2,10.1,10.4,.05,1.1,.4,3,[200]*3,[201,30,10])
        for key in ('clearance_ok','wall_budget_ok','bed_ok'):self.assertFalse(report[key])
        self.assertIn('nominal',report['evidence'])

    def test_cfd(self):
        result=w.duct_cfd(10,10,500,1,.000018,1.2)
        self.assertAlmostEqual(result['reference_m_s'],.3904917,places=6)
        self.assertLess(result['relative_error'],.001)
        self.assertLess(result['meshes'][-1]['relative_residual'],1e-7)
        self.assertLess(w.duct_cfd(20,10,500,.2,.000018,1.2)['relative_error'],.005)
        with self.assertRaisesRegex(ValueError,'laminar'):w.duct_cfd(10,10,500,50,.000018,1.2)
        with self.assertRaises(ValueError):w.duct_cfd(10,10,0,1,.000018,1.2)

    def test_no_unverified_learning(self):
        with tempfile.TemporaryDirectory() as folder, patch.object(w,'STORE',Path(folder)):
            p=Path(folder)
            report=dict(input={'test':1},poses=[dict(deg=0,accessible=False)],repaired=True,
                        assembly_pose=dict(deg=90,accessible=True,tool_clearance_mm=4),sha256={})
            for name in ('assembly.FCStd','assembly.step','bom.csv'):
                (p/name).write_bytes(b'fixture')
                report['sha256'][name]=hashlib.sha256(b'fixture').hexdigest()
            (p/'bom.csv').write_bytes(b'changed')
            with self.assertRaises(ValueError):w.record(p,report)
            self.assertEqual(w.repair_history()['examples'],[])
            (p/'bom.csv').write_bytes(b'fixture')
            w.record(p,report);w.record(p,report)
            self.assertEqual(len(w.repair_history()['examples']),1)

    def test_vision_rejects_urls(self):
        with self.assertRaises(ValueError):w.review_drawing('https://invalid.example/photo.png')
