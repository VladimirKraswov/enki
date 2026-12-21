import importlib.util
import sys
import types
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

with patch.dict(sys.modules, {'transcribe_cpp': types.SimpleNamespace(), 'developer_terms': types.SimpleNamespace(normalize_developer_dictation=lambda text: text)}):
    spec = importlib.util.spec_from_file_location('preview_fixture', Path(__file__).parents[1] / 'live_preview.py')
    preview = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(preview)


class PreviewAdmission(unittest.TestCase):
    def test_additional_hub_client_does_not_remove_desktop_or_open_other_addresses(self):
        with patch.dict(preview.os.environ, {'PREVIEW_CLIENT': '192.168.31.217', 'PREVIEW_CLIENTS': '192.168.31.223'}):
            for ip in ('127.0.0.1', '192.168.31.217', '192.168.31.223'):
                self.assertTrue(preview.Server.verify_request(None, Mock(), (ip, 123)))
                preview.ADMIT.release()
            self.assertFalse(preview.Server.verify_request(None, Mock(), ('192.168.31.99', 123)))

    def test_default_admission_keeps_existing_single_client_contract(self):
        with patch.dict(preview.os.environ, {'PREVIEW_CLIENT': '192.168.31.217', 'PREVIEW_CLIENTS': ''}):
            self.assertFalse(preview.Server.verify_request(None, Mock(), ('192.168.31.223', 123)))
