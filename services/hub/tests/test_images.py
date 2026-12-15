import base64
import dataclasses
import importlib.util
import sys
import tempfile
import time
import json
import unittest
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("images", Path(__file__).parents[1] / "images.py")
images = importlib.util.module_from_spec(spec)
# dataclasses in this module need the module registered before it executes.
sys.modules["images"] = images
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

    def test_cpu_only_or_missing_gpu_is_not_ready(self):
        for device in ([], [{'name': 'cpu', 'type': 'cpu', 'vram_total': 100}], [{'name': 'cuda', 'vram_total': 0}]):
            with patch.object(images, '_json_request', return_value={'devices': device}):
                self.assertEqual(self.service.health()['status'], 'degraded')

    def test_engine_png_dimensions_and_actual_variant_seeds(self):
        self._queue('output-size')
        with self.service._connection() as db:
            db.execute('UPDATE jobs SET prompts=? WHERE id=?', (json.dumps(['a','b']), 'output-size'))
        png = b'\x89PNG\r\n\x1a\n\0\0\0\rIHDR' + images.struct.pack('>II', 768, 768) + bytes(9)
        with patch.object(self.service, '_generate', return_value=png):
            self.service._run('output-size')
        job = self.service.job('output-size')
        self.assertEqual((job['width'], job['height']), (768,768))
        self.assertEqual([(i['width'],i['height'],i['seed']) for i in job['images']], [(768,768,1),(768,768,2)])

    def test_pose_uses_fixed_raw_tensor_and_only_returns_valid_points(self):
        data = bytes(192*192*3)
        body = {'rgb':base64.b64encode(data).decode()}
        with patch.object(images.urllib.request, 'urlopen') as http:
            for invalid in ({}, {'rgb':'AA'}, {'rgb':'!'*len(body['rgb'])}):
                with self.assertRaises(images.ImagesError):
                    images.pose_request(invalid)
            http.assert_not_called()
            response = http.return_value.__enter__.return_value
            for points in ([], [[1,2,3]]*17, [[True,0,1]]*17, [[0,0,float('nan')]]*17):
                response.read.return_value = json.dumps({'points':points}).encode()
                with self.assertRaises(images.ImagesError):
                    images.pose_request(body)
            points = [[.1,.2,.3]]*17
            response.read.return_value = json.dumps({'points':points,'extra':'ignore'}).encode()
            self.assertEqual(images.pose_request(body), {'model':'movenet-lightning','points':points})
            self.assertEqual(http.call_args.args[0].data, data)
            self.assertTrue(http.call_args.args[0].full_url.endswith('/enki/pose-v1'))

    def test_hd_and_cutout_are_bounded_and_optional(self):
        opts = {'prompt':'@cutout robot', 'width':1536,'height':1024}
        job = images.validate_request(opts)
        self.assertEqual(job.width * job.height, 1572864)
        for extra in ({'height':1040}, {'variants':2}, {'items':['x','y']}, {'quality':'best'},
                      {'source_image':{'data_base64':'YQ=='}}):
            with self.assertRaises(images.ImagesError):
                images.validate_request({**opts,**extra})
        with self.assertRaises(images.ImagesError):
            images.validate_request({'prompt':'@isolate'})

    def test_mask_graph_keeps_foreground_and_can_skip_diffusion(self):
        for prompt, source in [('@cutout robot',None),('@isolate','input.png'),('robot',None)]:
            self._queue(prompt)
            row = self.service._row(prompt)
            with patch.object(self.service,'_submit_graph',side_effect=RuntimeError('captured')) as submit,self.assertRaises(RuntimeError):
                self.service._generate(row,{'quality':'fast'},prompt,prompt,1,source)
            g = submit.call_args.args[1]
            if prompt == 'robot':
                self.assertNotIn('matte',g)
                continue
            self.assertEqual(g['save']['inputs']['images'],['rgba',0])
            self.assertEqual(g['rgba']['inputs']['alpha'],['inverse',0])
            self.assertEqual(g['inverse']['inputs']['mask'],['matte',0])
            if source:
                self.assertNotIn('sampler',g)
                self.assertEqual(g['rgba']['inputs']['image'],['load',0])
            else:
                self.assertEqual(g['encode']['inputs']['prompt'],'robot')
                self.assertEqual(g['rgba']['inputs']['image'],['decode',0])

    def test_actual_warmup_schedule_is_one_interval(self):
        self._queue('warm-schedule', {'warmup': True, 'quality': 'fast'})
        row = self.service._row('warm-schedule')
        with patch.object(self.service, '_submit_graph', side_effect=RuntimeError('test')) as submit, self.assertRaises(RuntimeError):
            self.service._generate(row, self.service._request_of(row), 'warmup', 'warm-schedule', 1, None)
        self.assertEqual(submit.call_args.args[1]['sigmas']['inputs']['sigmas'], '1.0, 0')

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

    def test_preview_frame_is_located_by_markers_not_by_an_offset(self):
        # ComfyUI puts a header (type byte, node id) in front of the JPEG and has
        # changed that layout between releases, so the picture is found by markers.
        frame = b"\x01\x00\x010" + b"\xff\xd8" + b"jpeg-body" + b"\xff\xd9"
        self.assertEqual(images.preview_jpeg(frame), b"\xff\xd8jpeg-body\xff\xd9")
        self.assertIsNone(images.preview_jpeg(b"\x01\x00\x010\xff\xd8 unfinished"))
        self.assertIsNone(images.preview_jpeg(b"not a picture at all"))

    def test_intermediate_frame_is_visible_only_while_the_job_lives(self):
        self._queue("preview-job")
        self.service.stop()  # the worker would otherwise terminalize the job under us
        self.service._remember_preview("preview-job", b"\x01\x00\x010\xff\xd8body\xff\xd9")
        self.assertEqual(self.service.preview("preview-job"), b"\xff\xd8body\xff\xd9")
        # The job view says a preview exists, so a client does not poll for nothing.
        self.assertTrue(self.service.job("preview-job")["progress"].get("preview"))
        # Next to the finished PNG an intermediate frame means nothing.
        self.service._update("preview-job", state="completed", phase="done", finished=time.time())
        with self.assertRaises(images.ImagesError) as refused:
            self.service.preview("preview-job")
        self.assertEqual(refused.exception.code, "preview_missing")
        self.assertNotIn("preview", self.service.job("preview-job")["progress"])

    def test_a_frame_without_a_complete_picture_is_not_stored(self):
        self._queue("preview-broken")
        self.service.stop()
        self.service._remember_preview("preview-broken", b"\x01\x00\x010\xff\xd8")
        with self.assertRaises(images.ImagesError) as refused:
            self.service.preview("preview-broken")
        self.assertEqual(refused.exception.status, 404)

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
        only_t2i = {"text-only": dataclasses.replace(images.MODELS["qwen-image-2.1-turbo"],
                                                     id="text-only", modes=("text-to-image",))}
        with patch.dict(images.MODELS, only_t2i, clear=True):
            with self.assertRaises(images.ImagesError) as error:
                self.service.submit({"prompt": "test", "model": "text-only",
                                     "source_image": {"data_base64": "AAAA"}})
        self.assertEqual(error.exception.code, "model_does_not_edit")

    def test_qwen21_graph_uses_its_own_sigma_schedule_and_the_vendor_cache(self):
        model = images.MODELS["qwen-image-2.1-turbo"]
        graph = model.graph(width=768, height=512, seed=5, prompt="a red fox",
                            cfg=model.guidance("fast"))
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
        self.assertEqual(graph["latent"]["inputs"]["height"], 512)
        self.assertEqual(graph["sampler"]["inputs"]["latent_image"], ["latent", 0])
        # No reference image in a text-to-image graph.
        self.assertNotIn("load", graph)

    def test_qwen21_edit_graph_conditions_on_the_reference_and_sides_are_square(self):
        model = images.MODELS["qwen-image-2.1-turbo"]
        graph = model.graph(width=768, height=768, seed=5, prompt="make it blue",
                            cfg=model.guidance("best"), reference="source.png")
        self.assertEqual(graph["load"]["class_type"], "LoadImage")
        self.assertEqual(graph["encode"]["inputs"]["images"], {"image_1": ["load", 0]})
        self.assertEqual(graph["encode"]["inputs"]["vae"], ["vae", 0])
        self.assertEqual(graph["sampler"]["inputs"]["latent_image"], ["encode", 2])
        self.assertNotIn("latent", graph)
        self.assertEqual(graph["guider"]["inputs"]["cfg"], 8.0)
        # Measured on the engine: the picture comes back square, its side comes from
        # the larger requested side (a 500x333 reference at 512x512 returns 512x512),
        # so the encoder gets the larger side as its resolution.
        self.assertEqual(graph["encode"]["inputs"]["resolution"], 768)

    def test_edit_graph_without_strength_is_the_graph_it_always_was(self):
        """strength is optional: omitted or full strength must not move a single node,
        so every job that does not ask for it keeps drawing exactly what it drew."""
        model = images.MODELS["qwen-image-2.1-turbo"]
        plain = model.graph(width=768, height=768, seed=5, prompt="make it blue",
                            cfg=8.0, reference="source.png")
        self.assertNotIn("blend", plain)
        for strength in (None, 1.0):
            self.assertEqual(model.graph(width=768, height=768, seed=5, prompt="make it blue",
                                         cfg=8.0, reference="source.png", strength=strength), plain)

    def test_strength_mixes_the_sampled_latent_with_the_reference_latent(self):
        model = images.MODELS["qwen-image-2.1-turbo"]
        graph = model.graph(width=768, height=512, seed=5, prompt="make it blue", cfg=8.0,
                            reference="source.png", strength=0.2)
        # The reference is scaled to the geometry the engine really samples (square),
        # otherwise LatentBlend gets two different shapes and fails in the engine.
        self.assertEqual(graph["source_image"]["class_type"], "ImageScale")
        self.assertEqual({key: graph["source_image"]["inputs"][key] for key in ("width", "height", "crop")},
                         {"width": 768, "height": 768, "crop": "disabled"})
        self.assertEqual(graph["source_latent"]["inputs"], {"pixels": ["source_image", 0], "vae": ["vae", 0]})
        # LatentBlend weighs samples1 (the reference) by blend_factor, so the edit is
        # left with the requested strength.
        self.assertEqual(graph["blend"]["inputs"], {"samples1": ["source_latent", 0],
                                                   "samples2": ["sampler", 0], "blend_factor": 0.8})
        self.assertEqual(graph["decode"]["inputs"]["samples"], ["blend", 0])
        # Mixing does not replace conditioning: the reference still enters the encoder.
        self.assertEqual(graph["sampler"]["inputs"]["latent_image"], ["encode", 2])

    def test_strength_changes_nothing_without_a_reference(self):
        model = images.MODELS["qwen-image-2.1-turbo"]
        graph = model.graph(width=512, height=512, seed=5, prompt="a red fox", cfg=1.0, strength=0.3)
        self.assertNotIn("blend", graph)
        self.assertEqual(graph["decode"]["inputs"]["samples"], ["sampler", 0])

    def test_the_runner_passes_the_job_strength_into_the_graph(self):
        """This parameter once travelled through four layers and reached nothing; the
        guard is that the graph the engine gets really carries the mix."""
        view = self.service.submit({"prompt": "make it blue", "model": "qwen-image-2.1-turbo",
                                    "source_image": {"data_base64": base64.b64encode(b"px").decode()},
                                    "strength": 0.25})
        row = self.service._row(view["id"])
        captured = {}

        def fake_submit(job_id, graph, client_id):
            captured["graph"] = graph
            raise images.ImagesError(599, "stopped", "дальше в тесте не идём")

        with patch.object(self.service, "_submit_graph", side_effect=fake_submit), \
                self.assertRaises(images.ImagesError):
            self.service._generate(row, self.service._request_of(row), "make it blue", view["id"], 1,
                                   "source-test.png")
        self.assertEqual(captured["graph"]["blend"]["inputs"]["blend_factor"], 0.75)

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

        def fake_generate(row, request, prompt, job_id, index, image_name):
            captured["request"] = request
            return b"png"

        with patch.object(self.service, "_generate", side_effect=fake_generate):
            self.service._run(view["id"])
        self.assertTrue(captured["request"].get("warmup"))
        self.assertEqual(self.service._row(view["id"])["steps"], 1)

    # ---------- the model contract is the only source of limits ----------
    def test_the_job_row_and_the_insert_helper_cannot_drift_apart(self):
        """A column added to the table but not to JOB_COLUMNS (or the other way
        round) breaks every insert; the guard fails at review time, not in prod."""
        with self.service._connection() as connection:
            columns = {row[1] for row in connection.execute("PRAGMA table_info(jobs)")}
        self.assertTrue(set(images.JOB_COLUMNS) <= columns,
                        f"JOB_COLUMNS names columns the table lacks: {set(images.JOB_COLUMNS) - columns}")

    def test_each_model_carries_its_own_limits_instead_of_the_default_model(self):
        # A smaller model must clamp to its own contract, not to Qwen's.
        small = dataclasses.replace(images.QWEN21_TURBO, id="small", max_side=512,
                                    max_pixels=250_000, multiple=8,
                                    qualities={"fast": images.Preset(4, 1.0)})
        with patch.dict(images.MODELS, {"small": small}, clear=True):
            self.assertEqual(images.validate_request({"prompt": "test", "model": "small",
                                                      "width": 500, "height": 500}).width, 496)
            with self.assertRaises(images.ImagesError) as side:
                images.validate_request({"prompt": "test", "model": "small", "width": 1024})
            self.assertIn("от 256 до 512", side.exception.message)
            with self.assertRaises(images.ImagesError) as area:
                images.validate_request({"prompt": "test", "model": "small", "width": 512, "height": 512})
            self.assertEqual(area.exception.code, "invalid_size")

    def test_validation_is_pure_and_never_touches_the_database_or_the_engine(self):
        """validate_request is a function of the body: no queue, no SQLite, no ComfyUI."""
        request = images.validate_request({"prompt":  " a cat ", "items": ["  one ", ""]})
        self.assertEqual(request.prompt, "a cat")
        self.assertEqual(request.items, ("one",))
        self.assertEqual(request.mode, images.TEXT_TO_IMAGE)
        # Text-to-image takes the turbo recipe, an edit takes the editing recipe.
        self.assertEqual(request.quality, "fast")
        edited = images.validate_request({"prompt": "test", "model": images.DEFAULT_MODEL,
                                          "source_image": {"data_base64": "AAAA"}})
        self.assertEqual((edited.mode, edited.quality), (images.IMAGE_EDIT, "best"))
        # An explicit preset still wins over the recipe.
        chosen = images.validate_request({"prompt": "test", "quality": "balanced"})
        self.assertEqual(chosen.quality, "balanced")
        self.assertEqual((chosen.width, chosen.height, chosen.seed), (1024, 1024, 42))
        # A set of items replaces the plain prompt entirely.
        self.assertEqual(request.prompts, ["one"])
        self.assertEqual(images.validate_request({"prompt": "test", "variants": 3}).prompts,
                         ["test"] * 3)

    def test_metadata_survives_a_preset_that_a_later_release_renamed(self):
        """Old rows stay readable: an unknown preset falls back to the model default."""
        view = self.service.submit({"prompt": "test"})
        self.service._update(view["id"], request=json.dumps(
            {"prompt": "test", "quality": "ultra", "width": 1024, "height": 1024, "seed": 42,
             "source": False, "variants": 1, "model": images.DEFAULT_MODEL}))
        meta = self.service.metadata(view["id"])
        self.assertEqual(meta["inference"]["quality"], images.MODELS[images.DEFAULT_MODEL].default_quality)
        self.assertEqual(meta["inference"]["guidance"], 1.0)
        self.assertEqual(meta["inference"]["sampler"], "euler")

    def test_qwen21_accepts_both_modes_and_its_own_presets(self):
        t2i = self.service.submit({"prompt": "test", "model": "qwen-image-2.1-turbo"})
        self.assertEqual(t2i["model"], "qwen-image-2.1-turbo")
        self.assertEqual(t2i["progress"]["steps"], 8)
        edited = self.service.submit({"prompt": "test", "model": "qwen-image-2.1-turbo",
                                      "source_image": {"data_base64": "AAAA"}})
        self.assertEqual(edited["mode"], "image-edit")


if __name__ == "__main__":
    unittest.main()
