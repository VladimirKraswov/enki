"""The Hub model registry and the V100 deployment are one contract.

The Hub builds a ComfyUI graph from `images.MODELS`; the GPU box serves whatever
files its engine actually has. Nothing in either place checks that they still
agree, so this test reads both sides of the repository and fails when a rename,
a removed checkpoint or a changed engine flag would make the Hub ask for a model
the engine does not have."""
import importlib.util
import json
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
spec = importlib.util.spec_from_file_location("images", ROOT / "services" / "hub" / "images.py")
images = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = images
spec.loader.exec_module(images)

VENDOR = json.loads((ROOT / "services" / "v100" / "comfyui" / "vendor.json").read_text())
UNIT = (ROOT / "services" / "v100" / "comfyui" / "comfyui.service").read_text()


class VendorContract(unittest.TestCase):
    def test_every_model_file_the_hub_asks_for_is_deployed(self):
        deployed = {(item["model"], item["role"]): item["file"] for item in VENDOR["models"]}
        for model_id, spec_model in images.MODELS.items():
            for role in ("unet", "clip", "vae"):
                with self.subTest(model=model_id, role=role):
                    self.assertIn((model_id, role), deployed,
                                  f"vendor.json knows nothing about {model_id}/{role}")
                    self.assertEqual(deployed[(model_id, role)], spec_model.files[role],
                                     f"{model_id}/{role}: the graph and the GPU disagree on the file name")
        # A file on the GPU that no registry entry uses is dead weight in VRAM and on disk.
        for model_id, role in deployed:
            with self.subTest(deployed=model_id, role=role):
                self.assertIn(model_id, images.MODELS,
                              f"vendor.json still lists {model_id}/{role}, which the Hub no longer uses")

    def test_the_unit_starts_exactly_the_documented_flags(self):
        """A flag added by hand on the GPU (or removed from the unit file) changes
        image quality or breaks generation; the manifest is the single source."""
        lines = UNIT.split("\n")
        start = next(index for index, line in enumerate(lines) if line.startswith("ExecStart="))
        command, index = "", start
        while index < len(lines):
            line = lines[index].rstrip()
            command += " " + line.lstrip()
            if not line.endswith("\\"):
                break
            index += 1
        for flag in VENDOR["engine"]["flags"]:
            self.assertIn(flag, command, f"{flag} is documented but the unit does not pass it")
        for flag in VENDOR["engine"]["forbidden_flags"]:
            self.assertNotIn(flag, command,
                             f"{flag} is forbidden: {VENDOR['engine']['forbidden_flags'][flag]}")

    def test_the_engine_address_matches_the_hub_default(self):
        self.assertEqual(images.COMFY, VENDOR["device"]["address"],
                         "the default ComfyUI address in the Hub and the documented GPU differ")


if __name__ == "__main__":
    unittest.main()
