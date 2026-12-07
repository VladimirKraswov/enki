import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace as NS
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import enki_cad as cad


class HelperTests(unittest.TestCase):
    def test_open_forwards_detail_and_reuses_identical_file(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'test.FCStd'
            doc = NS(Name='Actual', FileName=str(path), Objects=[NS(Name='Marker', Label='Marker', TypeId='App::FeaturePython')])
            api = NS(listDocuments=lambda: {'Actual': doc}, openDocument=Mock(), Version=lambda: ['1', '1', '4'])
            with patch.object(cad, '_freecad', return_value=api):
                self.assertNotIn('objects', cad.open_document(str(path)))
                self.assertEqual(cad.open_document(str(path), include_objects=True)['objects'][0]['name'], 'Marker')
            api.openDocument.assert_not_called()

    def test_backup_does_not_follow_existing_dangling_symlink(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'test.FCStd'
            path.write_bytes(b'original')
            link = Path(folder) / 'test.enki-backup-fixed.FCStd'
            missing = Path(folder) / 'must-not-exist'
            link.symlink_to(missing)
            doc = NS(Name='Actual', FileName=str(path), Objects=[])
            with patch.object(cad, '_freecad'), patch.object(cad, 'datetime') as clock:
                clock.now.return_value.strftime.return_value = 'fixed'
                result = cad.backup_document(doc)
            self.assertTrue(link.is_symlink())
            self.assertFalse(missing.exists())
            self.assertEqual(Path(result['backup']).read_bytes(), b'original')

    def test_common_requires_valid_shapes_and_a_completed_boolean(self):
        shape = NS(common=Mock(side_effect=RuntimeError('boolean failed')))
        doc = NS(Name='Actual', Objects=[], getObject=lambda _: NS(Shape=shape))
        metrics = {'bound_box': {'min': [0, 0, 1], 'max': [2, 2, 3]}, 'valid': True}
        with patch.object(cad, '_freecad'), patch.object(cad, 'object_info', side_effect=[metrics, {**metrics, 'valid': False}, metrics, metrics]):
            failed = cad.fit_report(doc)
            self.assertFalse(failed['common_reliable'])
            self.assertIn('skipped', failed['common_error'])
            shape.common.assert_not_called()
            failed = cad.fit_report(doc)
            self.assertFalse(failed['common_reliable'])
            self.assertIsNone(failed['common_volume'])
            self.assertIn('boolean failed', failed['common_error'])

    def test_save_does_not_claim_success_when_freecad_refuses(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'test.FCStd'
            path.write_bytes(b'old')
            doc = NS(Name='Actual', FileName=str(path), Objects=[], save=lambda: False)
            with patch.object(cad, '_freecad'), self.assertRaisesRegex(RuntimeError, 'не подтвердил'):
                cad.save_document(doc)


if __name__ == '__main__':
    unittest.main()
