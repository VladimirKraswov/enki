import importlib.util
import tempfile
import time
import json
import unittest
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("images", Path(__file__).parents[1] / "images.py")
images = importlib.util.module_from_spec(spec)
spec.loader.exec_module(images)


class ImagesService(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.token = self.root / "token"
        self.token.write_text("test-secret")
        self.env = patch.dict("os.environ", {"ENKI_HUB_IMAGES_TOKEN_FILE": str(self.token)})
        self.env.start()
        # A queued job must never reach the real ComfyUI from a unit test: the
        # default endpoint points at a closed local port for the whole test.
        self.comfy = patch.object(images, "COMFY", "http://127.0.0.1:9")
        self.comfy.start()
        self.service = images.Images(self.root)

    def tearDown(self):
        # The service owns a background worker; stop it before removing its SQLite database.
        self.service.stop()
        self.comfy.stop()
        self.env.stop()
        self.tmp.cleanup()

    def test_health_reports_presets_and_engine_readiness(self):
        with patch.object(images, "_json_request", return_value={"devices": [{"name": "Tesla V100", "vram_total": 100, "vram_free": 60}]}):
            health = self.service.health()
        self.assertEqual(health["status"], "ready")
        self.assertEqual(health["engine"]["device"], "Tesla V100")
        self.assertEqual(health["model"]["qualities"]["best"]["steps"], 8)
        self.assertEqual(health["queue"], {"pending": 0, "running": 0})

    def test_database_connections_are_closed_after_each_operation(self):
        original_connect = self.service._connect
        opened = []

        def tracked_connect():
            connection = original_connect()
            opened.append(connection)
            return connection

        with patch.object(self.service, "_connect", side_effect=tracked_connect):
            self.service.jobs()

        self.assertEqual(len(opened), 1)
        with self.assertRaises(images.sqlite3.ProgrammingError):
            opened[0].execute("SELECT 1")

    def test_auth_uses_constant_time_bearer_check(self):
        self.service.authorize({"Authorization": "Bearer test-secret"})
        with self.assertRaises(images.ImagesError) as error:
            self.service.authorize({"Authorization": "Bearer wrong"})
        self.assertEqual(error.exception.status, 401)

    def test_job_validation_rejects_invalid_quality_and_oversized_source(self):
        with self.assertRaises(images.ImagesError) as quality:
            self.service.submit({"prompt": "test", "quality": "unknown"})
        self.assertEqual(quality.exception.code, "invalid_quality")
        with self.assertRaises(images.ImagesError) as source:
            self.service.submit({"prompt": "test", "source_image": {"data_base64": "A" * (images.MAX_SOURCE_BYTES * 2)}})
        self.assertEqual(source.exception.code, "source_too_large")

    def test_cancel_only_interrupts_the_running_job_that_owns_comfy(self):
        def add_job(job_id, state):
            with self.service._connection() as db:
                db.execute("INSERT INTO jobs(id,state,created,mode,width,height,seed,phase,step,steps,prompts,images,request) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    (job_id, state, time.time(), "text-to-image", 1024, 1024, 1, state, 0, 4, json.dumps(["test"]), "[]", "{}"))

        add_job("queued", "queued")
        add_job("other-running", "running")
        add_job("owned-running", "running")
        self.service.current = "owned-running"
        self.service.current_prompt = "owned-prompt"
        with patch.object(images, "_json_request") as engine:
            self.assertEqual(self.service.cancel("queued")["state"], "cancelled")
            self.assertEqual(self.service.cancel("other-running")["state"], "cancelled")
            engine.assert_not_called()
            self.assertEqual(self.service.cancel("owned-running")["state"], "cancelled")
            engine.assert_called_once_with("/interrupt", {"prompt_id": "owned-prompt"}, timeout=15)

    # ---------- ETA and out-of-memory handling ----------
    def _queue(self, job_id, request=None):
        with self.service._connection() as db:
            db.execute("INSERT INTO jobs(id,state,created,mode,width,height,seed,phase,step,steps,prompts,images,request) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
                       (job_id, "queued", time.time(), "text-to-image", 512, 512, 1, "queued", 0, 4,
                        json.dumps(["test prompt"]), "[]", json.dumps(request or {"quality": "fast"})))

    def test_eta_is_shown_only_for_a_running_job_with_a_measured_interval(self):
        self._queue("eta-job")
        with self.service._connection() as db:
            db.execute("UPDATE jobs SET state='running', phase='sampling', step=3, eta_seconds=21 WHERE id='eta-job'")
        view = self.service._row("eta-job")
        self.assertEqual(images.progress_of(view)["eta_seconds"], 21)
        # A job without a measured interval must not invent one.
        with self.service._connection() as db:
            db.execute("UPDATE jobs SET eta_seconds=NULL WHERE id='eta-job'")
        self.assertNotIn("eta_seconds", images.progress_of(self.service._row("eta-job")))
        # A finished job has no remaining time.
        with self.service._connection() as db:
            db.execute("UPDATE jobs SET state='completed', eta_seconds=12 WHERE id='eta-job'")
        self.assertNotIn("eta_seconds", images.progress_of(self.service._row("eta-job")))

    def test_out_of_memory_text_is_recognised_and_generic_errors_are_not(self):
        for text in ("CUDA out of memory. Tried to allocate 2.00 GiB",
                     "allocation on device failed",
                     "RuntimeError: CUDA error: an illegal memory access"):
            self.assertTrue(images.is_out_of_memory(text), text)
        for text in ("ComfyUI вернул ошибку генерации", "prompt rejected", ""):
            self.assertFalse(images.is_out_of_memory(text), text)

    def test_one_controlled_retry_after_out_of_memory(self):
        self._queue("oom-job")
        out_of_memory = images.ImagesError(502, "engine_error", "CUDA out of memory. Tried to allocate 2.00 GiB")
        with patch.object(self.service, "_generate", side_effect=[out_of_memory, b"png-bytes"]) as generate, \
             patch.object(images, "free_engine_memory") as free:
            self.service._run("oom-job")
        self.assertEqual(generate.call_count, 2)
        self.assertEqual(free.call_count, 1)
        row = self.service._row("oom-job")
        self.assertEqual(row["state"], "completed")
        self.assertTrue((self.service.files / "oom-job" / "image-01.png").read_bytes() == b"png-bytes")

    def test_second_out_of_memory_fails_the_job_without_looping(self):
        self._queue("oom-twice")
        error = images.ImagesError(502, "engine_error", "CUDA out of memory")
        with patch.object(self.service, "_generate", side_effect=[error, error]) as generate, \
             patch.object(images, "free_engine_memory") as free:
            with self.assertRaises(images.ImagesError):
                self.service._run("oom-twice")
        self.assertEqual(generate.call_count, 2)
        self.assertEqual(free.call_count, 1)

    def test_non_memory_errors_are_not_retried(self):
        self._queue("plain-failure")
        error = images.ImagesError(502, "engine_error", "ComfyUI вернул ошибку генерации")
        with patch.object(self.service, "_generate", side_effect=error) as generate, \
             patch.object(images, "free_engine_memory") as free:
            with self.assertRaises(images.ImagesError):
                self.service._run("plain-failure")
        self.assertEqual(generate.call_count, 1)
        free.assert_not_called()

    # ---------- the single model registry ----------
    def test_health_describes_the_only_model_and_its_presets(self):
        with patch.object(images, "_json_request", return_value={"devices": [{"name": "Tesla V100"}]}):
            health = self.service.health()
        self.assertEqual([item["id"] for item in health["models"]], ["qwen-image-2.1-turbo"])
        model = health["model"]
        self.assertEqual(model["id"], "qwen-image-2.1-turbo")
        self.assertEqual(model["modes"], ["text-to-image", "image-edit"])
        self.assertEqual(sorted(model["qualities"]), ["balanced", "best", "fast"])
        self.assertEqual(model["qualities"]["best"]["cfg"], 8.0)
        self.assertEqual(model["quality_by_mode"], {"text-to-image": "fast", "image-edit": "best"})
        self.assertEqual(health["defaults"], {"text-to-image": "qwen-image-2.1-turbo",
                                              "image-edit": "qwen-image-2.1-turbo"})

    def test_unknown_model_is_rejected_and_the_mode_picks_the_recipe(self):
        with self.assertRaises(images.ImagesError) as error:
            self.service.submit({"prompt": "test", "model": "nope"})
        self.assertEqual(error.exception.code, "invalid_model")
        # Text-to-image takes the turbo recipe (CFG 1); an edit takes the vendor
        # editing recipe (CFG 8), which keeps the reference far closer.
        t2i = self.service.submit({"prompt": "test"})
        self.assertEqual(t2i["model"], "qwen-image-2.1-turbo")
        self.assertEqual(json.loads(self.service._row(t2i["id"])["request"])["quality"], "fast")
        edited = self.service.submit({"prompt": "test", "source_image": {"data_base64": "AAAA"}})
        self.assertEqual(edited["mode"], "image-edit")
        self.assertEqual(json.loads(self.service._row(edited["id"])["request"])["quality"], "best")

    def test_an_explicit_quality_still_wins(self):
        view = self.service.submit({"prompt": "test", "quality": "balanced"})
        self.assertEqual(json.loads(self.service._row(view["id"])["request"])["quality"], "balanced")
        with self.assertRaises(images.ImagesError) as error:
            self.service.submit({"prompt": "test", "quality": "ultra"})
        self.assertEqual(error.exception.code, "invalid_quality")

    def test_a_model_that_cannot_edit_refuses_a_source_image(self):
        # The guard stays even with one model: a future text-only entry must not
        # silently ignore a reference image.
        only_t2i = {"text-only": {**images.MODELS["qwen-image-2.1-turbo"], "id": "text-only",
                                  "modes": ["text-to-image"]}}
        with patch.dict(images.MODELS, only_t2i, clear=True):
            with self.assertRaises(images.ImagesError) as error:
                self.service.submit({"prompt": "test", "model": "text-only",
                                     "source_image": {"data_base64": "AAAA"}})
        self.assertEqual(error.exception.code, "model_does_not_edit")

    def test_qwen21_graph_uses_its_own_sigma_schedule_and_the_vendor_cache(self):
        model = images.MODELS["qwen-image-2.1-turbo"]
        graph = self.service._workflow_qwen21(768, 512, 5, "a red fox", model["qualities"]["fast"],
                                              model["files"], model.get("cache"))
        self.assertEqual(graph["unet"]["inputs"]["unet_name"], "qwen_image_2.1_turbo_bf16.safetensors")
        self.assertEqual(graph["clip"]["inputs"]["type"], "qwen_image")
        self.assertEqual(graph["sampler"]["class_type"], "SamplerCustomAdvanced")
        self.assertEqual(graph["sigmas"]["inputs"]["sigmas"], images.QWEN21_TURBO_SIGMAS)
        self.assertEqual(graph["sampler_sel"]["inputs"]["sampler_name"], "euler")
        # The guider consumes the cached model, not the raw loader.
        self.assertEqual(graph["cache"]["class_type"], "QwenImage21Cache")
        self.assertEqual(graph["cache"]["inputs"], {"model": ["unet", 0], "device": "auto", "dtype": "default"})
        self.assertEqual(graph["guider"]["inputs"]["model"], ["cache", 0])
        self.assertEqual(graph["guider"]["inputs"]["cfg"], 1.0)
        self.assertEqual(graph["latent"]["inputs"]["width"], 768)
        self.assertNotIn("load", graph)

    def test_qwen21_edit_graph_samples_the_reference_size(self):
        model = images.MODELS["qwen-image-2.1-turbo"]
        graph = self.service._workflow_qwen21(768, 768, 5, "make it blue", model["qualities"]["best"],
                                              model["files"], model.get("cache"), "source.png", 0.8)
        self.assertEqual(graph["load"]["class_type"], "LoadImage")
        self.assertEqual(graph["encode"]["inputs"]["images"], {"image_1": ["load", 0]})
        self.assertEqual(graph["encode"]["inputs"]["vae"], ["vae", 0])
        self.assertEqual(graph["sampler"]["inputs"]["latent_image"], ["encode", 2])
        self.assertNotIn("latent", graph)
        self.assertEqual(graph["guider"]["inputs"]["cfg"], 8.0)

    # ---------- model warm-up ----------
    def test_warmup_queues_a_one_step_job_for_the_chosen_model(self):
        view = self.service.warmup({"model": "qwen-image-2.1-turbo"})
        self.assertEqual(view["mode"], "warmup")
        self.assertEqual(view["model"], "qwen-image-2.1-turbo")
        self.assertEqual(view["progress"]["steps"], 1)
        with self.assertRaises(images.ImagesError) as error:
            self.service.warmup({"model": "nope"})
        self.assertEqual(error.exception.code, "invalid_model")

    def test_warmup_jobs_are_hidden_from_the_job_list(self):
        self.service.warmup({"model": "qwen-image-2.1-turbo"})
        self._queue("visible-job")
        listed = [item["id"] for item in self.service.jobs(limit=10)["items"]]
        self.assertIn("visible-job", listed)
        self.assertTrue(all(item["mode"] != "warmup" for item in self.service.jobs(limit=10)["items"]))

    def test_warmup_runs_a_single_step_graph(self):
        view = self.service.warmup({"model": "qwen-image-2.1-turbo"})
        captured = {}

        def fake_generate(row, request, prompt, job_id, index, image_name, denoise):
            captured["request"] = request
            return b"png"

        with patch.object(self.service, "_generate", side_effect=fake_generate):
            self.service._run(view["id"])
        self.assertTrue(captured["request"].get("warmup"))
        self.assertEqual(self.service._row(view["id"])["steps"], 1)

    # ---------- Qwen-Image 2.1 Turbo ----------
    def test_qwen21_graph_uses_its_own_sigma_schedule_and_guider(self):
        model = images.MODELS["qwen-image-2.1-turbo"]
        graph = self.service._workflow_qwen21(768, 512, 5, "a red fox", model["qualities"]["fast"], model["files"])
        self.assertEqual(graph["unet"]["inputs"]["unet_name"], "qwen_image_2.1_turbo_bf16.safetensors")
        self.assertEqual(graph["clip"]["inputs"]["type"], "qwen_image")
        self.assertEqual(graph["sampler"]["class_type"], "SamplerCustomAdvanced")
        self.assertEqual(graph["sigmas"]["inputs"]["sigmas"], images.QWEN21_TURBO_SIGMAS)
        self.assertEqual(graph["sampler_sel"]["inputs"]["sampler_name"], "euler")
        self.assertEqual(graph["guider"]["inputs"]["cfg"], 1.0)
        self.assertEqual(graph["latent"]["inputs"]["width"], 768)
        self.assertEqual(graph["latent"]["inputs"]["height"], 512)
        # No reference image in a text-to-image graph.
        self.assertNotIn("load", graph)
        self.assertEqual(graph["sampler"]["inputs"]["latent_image"], ["latent", 0])

    def test_qwen21_edit_graph_samples_the_reference_size(self):
        model = images.MODELS["qwen-image-2.1-turbo"]
        graph = self.service._workflow_qwen21(768, 768, 5, "make it blue", model["qualities"]["best"],
                                              model["files"], model.get("cache"), "source.png", 0.8)
        self.assertEqual(graph["load"]["class_type"], "LoadImage")
        self.assertEqual(graph["encode"]["inputs"]["images"], {"image_1": ["load", 0]})
        self.assertEqual(graph["encode"]["inputs"]["vae"], ["vae", 0])
        self.assertEqual(graph["sampler"]["inputs"]["latent_image"], ["encode", 2])
        self.assertNotIn("latent", graph)
        self.assertEqual(graph["guider"]["inputs"]["cfg"], 8.0)

    def test_qwen21_accepts_both_modes_and_its_own_presets(self):
        t2i = self.service.submit({"prompt": "test", "model": "qwen-image-2.1-turbo"})
        self.assertEqual(t2i["model"], "qwen-image-2.1-turbo")
        self.assertEqual(t2i["progress"]["steps"], 8)
        edited = self.service.submit({"prompt": "test", "model": "qwen-image-2.1-turbo",
                                      "source_image": {"data_base64": "AAAA"}})
        self.assertEqual(edited["mode"], "image-edit")


if __name__ == "__main__":
    unittest.main()
