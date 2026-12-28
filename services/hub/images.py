"""Enki Hub images service.

The Hub is the single gateway for image generation and editing: callers talk to
the Hub, the Hub talks to ComfyUI (Qwen-Image 2.1 Turbo on a Tesla V100).

Layout of this module — one file because the Hub runs it as one unit:

  * `ModelSpec` — the whole model contract in one place: limits, sampling presets,
    vendor files, the sigma schedule and the ComfyUI graph. Adding a model means
    adding one entry to `MODELS`, not editing the queue, the API or the worker.
  * `validate_request` — pure request validation, no database and no engine.
  * `Images` — SQLite queue, one worker thread, and the thin HTTP surface.

Design
  * one job is one `ModelSpec`; limits and presets always come from that spec,
    never from a global "current model";
  * progress is real: step counters arrive over the ComfyUI WebSocket, not by polling;
  * states: queued -> running -> completed | failed | cancelled (cancel interrupts ComfyUI).

API (all under /api/images, Authorization: Bearer <token>)
  GET    /health                     service, models and queue status
  POST   /jobs                       create a job            -> 201 job
  POST   /model                      warm a model into VRAM   -> 202 job
  GET    /jobs?state=&limit=         list recent jobs
  GET    /jobs/<id>                  one job with progress
  DELETE /jobs/<id>                  cancel a queued or running job
  GET    /jobs/<id>/images/<name>    PNG of a finished image
  GET    /jobs/<id>/metadata         request/inference metadata of a job
"""
from __future__ import annotations

import base64
import contextlib
import hmac
import json
import os
import queue
import socket
import sqlite3
import struct
import threading
import time
import urllib.parse
import urllib.request
import uuid
from dataclasses import dataclass, field
from pathlib import Path

COMFY = os.environ.get("ENKI_HUB_IMAGES_COMFY", "http://192.168.31.96:8188")

# Generation modes, spelled once.
TEXT_TO_IMAGE = "text-to-image"
IMAGE_EDIT = "image-edit"

# Limits shared by every model (request shape, not model behaviour).
MAX_PROMPT = 2000
MAX_ITEMS = 8
MAX_ITEM_LENGTH = 160
MAX_VARIANTS = 4
MAX_SOURCE_BYTES = 8 * 1024 * 1024
MAX_BODY = 16 * 1024 * 1024
MIN_SIDE = 256
KEEP_JOBS = 200
STATES = ("queued", "running", "completed", "failed", "cancelled")
JOB_COLUMNS = ("id", "state", "created", "mode", "width", "height", "seed", "phase",
               "step", "steps", "prompts", "images", "model", "request")


class ImagesError(Exception):
    def __init__(self, status: int, code: str, message: str):
        super().__init__(message)
        self.status, self.code, self.message = status, code, message


# ---------------------------------------------------------------- engine client
# Everything that speaks ComfyUI lives here: plain HTTP, the multipart upload,
# the WebSocket progress reader and the memory-retry helpers.


def _json_request(path: str, body: dict | None = None, timeout: float = 1800) -> dict:
    data = json.dumps(body).encode() if body is not None else None
    headers = {"Content-Type": "application/json"} if data else {}
    request = urllib.request.Request(COMFY + path, data=data, headers=headers)
    with urllib.request.urlopen(request, timeout=timeout) as response:
        return json.loads(response.read() or b"{}")


def _binary_request(path: str, timeout: float = 120) -> bytes:
    with urllib.request.urlopen(COMFY + path, timeout=timeout) as response:
        png = response.read(8 * 1024 * 1024 + 1)
        if len(png) > 8 * 1024 * 1024 or not png_size(png):
            raise ImagesError(502, 'engine_png', 'Движок не вернул PNG допустимого размера')
        return png


def png_size(png: bytes) -> tuple[int, int] | None:
    if len(png) < 33 or not png.startswith(b'\x89PNG\r\n\x1a\n\0\0\0\rIHDR'):
        return None
    w, h = struct.unpack_from('>II', png, 16)
    return (w, h) if 0 < w <= 2048 and 0 < h <= 2048 else None


def pose_request(body: dict) -> dict:
    encoded = body.get('rgb') if isinstance(body, dict) else None
    if not isinstance(encoded, str) or len(encoded) != 192 * 192 * 4:
        raise ImagesError(422, 'pose_input', 'Ожидается RGB 192×192')
    try:
        raw = base64.b64decode(encoded, validate=True)
        if len(raw) != 192 * 192 * 3:
            raise ValueError()
    except ValueError:
        raise ImagesError(422, 'pose_input', 'Повреждённый RGB') from None
    request = urllib.request.Request(COMFY + '/enki/pose-v1', data=raw,
                                     headers={'Content-Type':'application/octet-stream'})
    try:
        with urllib.request.urlopen(request, timeout=10) as response:
            points = json.loads(response.read(8192))['points']
        if (not isinstance(points, list) or len(points) != 17 or
                not all(isinstance(point, list) and len(point) == 3 and
                        all(type(v) in (int, float) and 0 <= v <= 1 for v in point) for point in points)):
            raise ValueError()
        return {'model':'movenet-lightning', 'points':points}
    except (OSError, ValueError, TypeError, KeyError):
        raise ImagesError(503, 'pose_unavailable', 'Сервис распознавания позы не готов') from None


def preview_jpeg(frame: bytes) -> bytes | None:
    """Extract a preview picture from a ComfyUI binary WebSocket frame.

    The frame is a small header (type byte, node id) followed by JPEG, and the
    header layout has changed between ComfyUI releases. The picture is therefore
    located by its markers rather than by an offset: a frame that does not hold a
    complete JPEG returns nothing instead of a broken image in the interface.
    """
    start = frame.find(b"\xff\xd8")
    end = frame.rfind(b"\xff\xd9")
    if start < 0 or end <= start or end - start > 512 * 1024:
        return None
    return frame[start:end + 2]


def _upload_png(filename: str, payload: bytes) -> str:
    boundary = "----hub" + uuid.uuid4().hex
    body = b"".join([
        f"--{boundary}\r\nContent-Disposition: form-data; name=\"image\"; filename=\"{filename}\"\r\n"
        f"Content-Type: image/png\r\n\r\n".encode(), payload,
        f"\r\n--{boundary}\r\nContent-Disposition: form-data; name=\"overwrite\"\r\n\r\ntrue\r\n".encode(),
        f"--{boundary}--\r\n".encode(),
    ])
    request = urllib.request.Request(COMFY + "/upload/image", data=body,
                                     headers={"Content-Type": f"multipart/form-data; boundary={boundary}"})
    with urllib.request.urlopen(request, timeout=300) as response:
        return json.loads(response.read()).get("name", filename)


def is_out_of_memory(message: str) -> bool:
    """ComfyUI/PyTorch out-of-memory text, in the shapes the engine actually emits."""
    text = (message or "").lower()
    return "out of memory" in text or "cuda error" in text or "allocation on device" in text


def free_engine_memory() -> None:
    """Ask ComfyUI to unload models and free VRAM. Best effort: a failed free must
    not hide the original error, and nothing is replayed beyond one retry."""
    try:
        _json_request("/free", {"unload_models": True, "free_memory": True}, timeout=120)
    except Exception:  # noqa: BLE001 - the retry itself reports the real state
        pass
    time.sleep(2)


class ProgressSocket:
    """Minimal ComfyUI WebSocket reader: step counters and preview frames for one prompt id."""

    def __init__(self, prompt_id: str, client_id: str, on_progress, on_preview=None):
        self.prompt_id = prompt_id
        self.client_id = client_id
        self.on_progress = on_progress
        self.on_preview = on_preview
        self.stop = threading.Event()
        self.thread = threading.Thread(target=self._run, daemon=True)

    def start(self) -> "ProgressSocket":
        self.thread.start()
        return self

    def _run(self):
        url = urllib.parse.urlsplit(COMFY)
        try:
            connection = socket.create_connection((url.hostname, url.port or 80), timeout=5)
        except OSError:
            return
        try:
            key = base64.b64encode(os.urandom(16)).decode()
            connection.sendall((
                f"GET /ws?clientId={self.client_id} HTTP/1.1\r\n"
                f"Host: {url.hostname}:{url.port or 80}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n"
            ).encode())
            buffer = b""
            while b"\r\n\r\n" not in buffer:
                chunk = connection.recv(4096)
                if not chunk:
                    return
                buffer += chunk
            if b" 101 " not in buffer.split(b"\r\n", 1)[0]:
                return
            connection.settimeout(1.0)
            payload = b""
            while not self.stop.is_set():
                header = self._read(connection, 2)
                if not header:
                    return
                opcode = header[0] & 0x0F
                length = header[1] & 0x7F
                if length == 126:
                    length = struct.unpack(">H", self._read(connection, 2))[0]
                elif length == 127:
                    length = struct.unpack(">Q", self._read(connection, 8))[0]
                data = self._read(connection, length) if length else b""
                if opcode == 0x8:
                    return
                if opcode == 0x2:
                    # Preview frames arrive as binary: JPEG behind a ComfyUI header.
                    # They are a courtesy to the interface, never a reason to lose
                    # the step counters, so a failing handler is swallowed here.
                    if header[0] & 0x80 and self.on_preview is not None:
                        try:
                            self.on_preview(data)
                        except Exception:  # noqa: BLE001 - previews must not break the socket reader
                            pass
                    continue
                if opcode not in (0x1, 0x0):
                    continue
                payload += data
                if header[0] & 0x80:
                    self._consume(payload)
                    payload = b""
        except OSError:
            return
        finally:
            self.stop.set()
            try:
                connection.close()
            except OSError:
                pass

    def _read(self, connection, length):
        data = b""
        while len(data) < length:
            if self.stop.is_set():
                return b""
            try:
                chunk = connection.recv(length - len(data))
            except socket.timeout:
                continue
            if not chunk:
                return b""
            data += chunk
        return data

    def _consume(self, payload: bytes):
        try:
            message = json.loads(payload)
        except ValueError:
            return
        if message.get("data", {}).get("prompt_id") not in (None, self.prompt_id):
            return
        data = message.get("data") or {}
        if message.get("type") != "progress":
            return
        try:
            self.on_progress(int(data.get("value") or 0), int(data.get("max") or 1))
        except Exception:  # noqa: BLE001 - progress must not break the socket reader
            pass


# ------------------------------------------------------------------ model contract


@dataclass(frozen=True)
class Preset:
    """One sampling preset. Step count is fixed by the model's sigma schedule, so a
    preset changes guidance only."""

    steps: int
    cfg: float

    def as_dict(self) -> dict:
        return {"steps": self.steps, "cfg": self.cfg}


@dataclass(frozen=True)
class ModelSpec:
    """Everything the service needs to know about one model: what it can do, what
    it is allowed to produce, which files it uses and how to ask the engine for it.

    A job resolves its spec once, at submit time; validation, progress and metadata
    then read the same values, so limits can never disagree with the graph."""

    id: str
    title: str
    modes: tuple[str, ...]
    qualities: dict[str, Preset]
    files: dict[str, str]
    sigmas: str
    quality_by_mode: dict[str, str] = field(default_factory=dict)
    default_quality: str = "fast"
    multiple: int = 16
    max_side: int = 1536
    max_pixels: int = 1024 * 1024
    cache: dict[str, str] = field(default_factory=dict)
    sampler: str = "euler"

    # ---- presets -------------------------------------------------------
    def has_quality(self, quality: str) -> bool:
        return quality in self.qualities

    def preset(self, quality: str | None) -> Preset:
        """The named preset, falling back to the model default instead of raising:
        a stored job may name a preset that a later release renamed."""
        return self.qualities.get(quality or "", self.qualities[self.default_quality])

    def steps(self, quality: str | None) -> int:
        return self.preset(quality).steps

    def guidance(self, quality: str | None) -> float:
        return self.preset(quality).cfg

    def quality_for(self, mode: str, requested: str | None) -> str:
        """The recipe for a mode unless the caller asked for a preset explicitly."""
        return requested or self.quality_by_mode.get(mode, self.default_quality)

    # ---- request limits ------------------------------------------------
    def clamp_side(self, value, default: int, name: str) -> int:
        try:
            number = int(value if value is not None else default)
        except (TypeError, ValueError):
            raise ImagesError(422, "invalid_size", f"{name}: целое число")
        if number < MIN_SIDE or number > self.max_side:
            raise ImagesError(422, "invalid_size", f"{name}: от {MIN_SIDE} до {self.max_side}")
        return number - (number % self.multiple)

    # ---- descriptions for /health --------------------------------------
    def limits(self) -> dict:
        """The wire shape clients use to clamp their own inputs."""
        return {"id": self.id, "title": self.title, "steps": self.steps(self.default_quality),
                "multiple": self.multiple, "max_side": self.max_side, "max_pixels": self.max_pixels,
                "max_items": MAX_ITEMS, "max_variants": MAX_VARIANTS,
                "default_quality": self.default_quality,
                "qualities": {name: preset.as_dict() for name, preset in self.qualities.items()},
                "quality_by_mode": dict(self.quality_by_mode), "modes": list(self.modes)}

    def summary(self) -> dict:
        """What a client needs to offer the model (and to warm it up)."""
        return {"id": self.id, "title": self.title, "modes": list(self.modes),
                "default_quality": self.default_quality, "qualities": sorted(self.qualities)}

    # ---- engine graph --------------------------------------------------
    def graph(self, *, width: int, height: int, seed: int, prompt: str, cfg: float,
              reference: str | None = None, strength: float | None = None) -> dict:
        """ComfyUI graph for this model: its own sigma schedule, euler, CFG from the
        preset. A reference image goes into the encoder as a VAE latent, the way the
        official edit template does it. The engine samples a square whose side comes
        from the larger side of the request, not from the reference size (measured:
        a 500x333 reference drawn at 512x512 comes back 512x512). strength<1 adds a
        mix with the reference, see the note in the reference branch."""
        encode: dict = {"clip": ["clip", 0], "prompt": prompt, "negative_prompt": "",
                        "resolution": max(width, height)}
        if reference:
            encode["vae"] = ["vae", 0]
            encode["images"] = {"image_1": ["load", 0]}
        graph = {
            "unet": {"class_type": "UNETLoader",
                     "inputs": {"unet_name": self.files["unet"], "weight_dtype": "default"}},
            "clip": {"class_type": "CLIPLoader",
                     "inputs": {"clip_name": self.files["clip"], "type": self.files["clip_type"]}},
            "vae": {"class_type": "VAELoader", "inputs": {"vae_name": self.files["vae"]}},
            "encode": {"class_type": "TextEncodeQwenImage21", "inputs": encode},
            "noise": {"class_type": "RandomNoise", "inputs": {"noise_seed": seed}},
            "sampler_sel": {"class_type": "KSamplerSelect", "inputs": {"sampler_name": self.sampler}},
            "sigmas": {"class_type": "ManualSigmas", "inputs": {"sigmas": self.sigmas}},
            "guider": {"class_type": "CFGGuider",
                       "inputs": {"model": ["cache", 0], "positive": ["encode", 0],
                                  "negative": ["encode", 1], "cfg": cfg}},
            "cache": {"class_type": "QwenImage21Cache",
                      "inputs": {"model": ["unet", 0],
                                 "device": self.cache.get("device", "auto"),
                                 "dtype": self.cache.get("dtype", "default")}},
            "sampler": {"class_type": "SamplerCustomAdvanced",
                        "inputs": {"noise": ["noise", 0], "guider": ["guider", 0],
                                   "sampler": ["sampler_sel", 0], "sigmas": ["sigmas", 0]}},
            "decode": {"class_type": "VAEDecode", "inputs": {"samples": ["sampler", 0], "vae": ["vae", 0]}},
            "save": {"class_type": "SaveImage", "inputs": {"images": ["decode", 0], "filename_prefix": "hub"}},
        }
        if reference:
            graph["load"] = {"class_type": "LoadImage", "inputs": {"image": reference}}
            graph["sampler"]["inputs"]["latent_image"] = ["encode", 2]
            if strength is not None and strength < 1.0:
                # Measured on the engine (33 runs, one seed): this model has no usable
                # partial denoise. Cutting or rescaling its sigma schedule collapses to
                # noise (98…100% of pixels resemble neither the source nor the edit),
                # and a constant noise mask only survives down to 0.8. Starting from
                # the reference latent (KSampler+VAEEncode) does stay clean, but its
                # instruction is all-or-nothing: up to 0.85 nothing is edited, from 0.9
                # the whole frame is repainted. Mixing the sampled latent with the
                # reference latent is the honest dial: at strength 0.2 the frame stays
                # 218/1556 away from the source with its dark detail intact, at 0.8 it
                # is 146 away from a full edit. Mid values are a real half-tone, which
                # is documented rather than hidden.
                side = max(width, height)
                graph["source_image"] = {"class_type": "ImageScale",
                                         "inputs": {"image": ["load", 0], "upscale_method": "bicubic",
                                                    "width": side, "height": side, "crop": "disabled"}}
                graph["source_latent"] = {"class_type": "VAEEncode",
                                          "inputs": {"pixels": ["source_image", 0], "vae": ["vae", 0]}}
                # LatentBlend weighs samples1 by blend_factor, so the edit is 1-factor.
                graph["blend"] = {"class_type": "LatentBlend",
                                  "inputs": {"samples1": ["source_latent", 0], "samples2": ["sampler", 0],
                                             "blend_factor": round(1.0 - strength, 6)}}
                graph["decode"]["inputs"]["samples"] = ["blend", 0]
        else:
            graph["latent"] = {"class_type": "EmptyLatentImage",
                               "inputs": {"width": width, "height": height, "batch_size": 1}}
            graph["sampler"]["inputs"]["latent_image"] = ["latent", 0]
        return graph


# Qwen-Image 2.1 Turbo is the only model on this GPU. It ships an explicit sigma
# schedule (official ComfyUI template): 8 intervals from 1.0 to 0, sampled with
# euler. The step count is not free to choose, so quality presets change CFG only.
QWEN21_TURBO_SIGMAS = "1.0, 0.978453, 0.95418, 0.926626, 0.89508, 0.845148, 0.704534, 0.414568, 0"

# Text-to-image takes the vendor recipe for the turbo checkpoint: CFG 1. An edit
# takes the vendor recipe for editing: CFG 8, which keeps the reference far closer
# than CFG 1 does (measured: correlation 0.41 vs 0.27).
QWEN21_TURBO = ModelSpec(
    id="qwen-image-2.1-turbo",
    title="Qwen-Image 2.1 Turbo",
    max_pixels=1536 * 1024,
    modes=(TEXT_TO_IMAGE, IMAGE_EDIT),
    qualities={"fast": Preset(8, 1.0), "balanced": Preset(8, 4.0), "best": Preset(8, 8.0)},
    quality_by_mode={TEXT_TO_IMAGE: "fast", IMAGE_EDIT: "best"},
    files={"unet": "qwen_image_2.1_turbo_bf16.safetensors",
           "clip": "qwen3vl_8b_int8_convrot.safetensors",
           "clip_type": "qwen_image",
           "vae": "qwen_image_2.1_vae_bf16.safetensors"},
    sigmas=QWEN21_TURBO_SIGMAS,
    # Vendor cache node: auto uses spare VRAM then RAM, lossless storage.
    cache={"device": "auto", "dtype": "default"},
)

MODELS: dict[str, ModelSpec] = {QWEN21_TURBO.id: QWEN21_TURBO}
DEFAULT_MODEL = QWEN21_TURBO.id


def resolve_model(model_id) -> ModelSpec:
    """The spec behind a requested id, or a 422 naming what is available."""
    model = MODELS.get(str(model_id or "").strip().lower())
    if model is None:
        raise ImagesError(422, "invalid_model", "model: " + ", ".join(MODELS))
    return model


def model_of(row: sqlite3.Row) -> ModelSpec:
    """The spec a stored job belongs to. Never raises: a job written by an older
    release must still be readable after its model disappears from the registry."""
    stored = row["model"] if "model" in row.keys() else None
    return MODELS.get(stored or DEFAULT_MODEL, MODELS[DEFAULT_MODEL])


# ------------------------------------------------------------------ request body


@dataclass(frozen=True)
class JobRequest:
    """A validated job: everything the queue and the engine need, already legal."""

    model: ModelSpec
    mode: str
    prompt: str
    items: tuple[str, ...]
    width: int
    height: int
    seed: int
    quality: str
    variants: int
    strength: float | None
    source: bytes | None

    @property
    def steps(self) -> int:
        return 1 if self.prompt == '@isolate' else self.model.steps(self.quality)

    @property
    def prompts(self) -> list[str]:
        return list(self.items) or [self.prompt] * self.variants

    def as_dict(self) -> dict:
        return {"prompt": self.prompt, "items": list(self.items), "width": self.width,
                "height": self.height, "seed": self.seed, "strength": self.strength,
                "source": self.source is not None, "quality": self.quality,
                "variants": self.variants, "model": self.model.id}


def validate_request(data: dict) -> JobRequest:
    """Check a POST /jobs body against the requested model's contract.

    Pure on purpose: no database, no engine, so every rule is testable in isolation.
    Error codes and messages are the public contract of the service."""
    if not isinstance(data, dict):
        raise ImagesError(400, "invalid_body", "Нужен JSON-объект")
    prompt = str(data.get("prompt") or "").strip()
    if not prompt or len(prompt) > MAX_PROMPT:
        raise ImagesError(422, "invalid_prompt", f"prompt: от 1 до {MAX_PROMPT} символов")
    items_raw = data.get("items") or []
    if not isinstance(items_raw, list) or len(items_raw) > MAX_ITEMS:
        raise ImagesError(422, "invalid_items", f"items: не больше {MAX_ITEMS} строк")
    items = tuple(str(item).strip()[:MAX_ITEM_LENGTH] for item in items_raw if str(item).strip())

    source_data = data.get("source_image")
    mode = IMAGE_EDIT if source_data is not None else TEXT_TO_IMAGE
    model = resolve_model(data.get("model") or DEFAULT_MODEL)
    if source_data is not None and IMAGE_EDIT not in model.modes:
        raise ImagesError(422, "model_does_not_edit",
                          f"{model.title} не редактирует изображения: выберите "
                          + ", ".join(key for key, item in MODELS.items() if IMAGE_EDIT in item.modes))

    requested = data.get("quality")
    quality = model.quality_for(mode, None if requested is None else str(requested).strip().lower())
    if not model.has_quality(quality):
        raise ImagesError(422, "invalid_quality", "quality: " + ", ".join(model.qualities))

    try:
        variants = int(data.get("variants") if data.get("variants") is not None else 1)
    except (TypeError, ValueError):
        raise ImagesError(422, "invalid_variants", "variants: целое число")
    if variants < 1 or variants > MAX_VARIANTS:
        raise ImagesError(422, "invalid_variants", f"variants: от 1 до {MAX_VARIANTS}")
    if variants > 1 and items:
        raise ImagesError(422, "invalid_variants", "variants и items вместе не поддерживаются")

    width = model.clamp_side(data.get("width"), 1024, "width")
    height = model.clamp_side(data.get("height"), 1024, "height")
    if prompt == '@isolate' and (source_data is None or variants != 1 or items or data.get('strength') is not None):
        raise ImagesError(422, 'invalid_source', 'Отделение фона требует один исходник без смешивания')
    if prompt == '@cutout' or (items and (prompt.startswith('@cutout ') or any(i.startswith('@') for i in items))):
        raise ImagesError(422, 'invalid_prompt', 'Для прозрачного фона укажите одно описание')
    if width * height > 1024**2 and (source_data is not None or variants != 1 or items or quality != 'fast'):
        raise ImagesError(422, 'invalid_size', 'HD: одно изображение из текста, режим fast')
    if width * height > model.max_pixels:
        raise ImagesError(422, "invalid_size", f"Не больше {model.max_pixels} пикселей")
    try:
        seed = int(data.get("seed") if data.get("seed") is not None else 42)
    except (TypeError, ValueError):
        raise ImagesError(422, "invalid_seed", "seed: целое число")

    source = _validated_source(source_data, items)
    strength = _validated_strength(data.get("strength"), source)
    return JobRequest(model=model, mode=mode, prompt=prompt, items=items, width=width, height=height,
                      seed=seed, quality=quality, variants=variants, strength=strength, source=source)


def _validated_source(source_data, items: tuple[str, ...]) -> bytes | None:
    if source_data is None:
        return None
    if not isinstance(source_data, dict) or not source_data.get("data_base64"):
        raise ImagesError(422, "invalid_source", "source_image: нужен data_base64")
    if items:
        raise ImagesError(422, "invalid_source", "Редактирование принимает один исходник и один prompt")
    try:
        source = base64.b64decode(source_data["data_base64"], validate=False)
    except Exception:  # noqa: BLE001
        raise ImagesError(422, "invalid_source", "source_image: некорректный base64")
    if len(source) > MAX_SOURCE_BYTES:
        raise ImagesError(413, "source_too_large", "Исходник до 8 МиБ")
    return source


def _validated_strength(strength, source: bytes | None) -> float | None:
    if strength is None:
        return None
    try:
        value = min(1.0, max(0.0, float(strength)))
    except (TypeError, ValueError):
        raise ImagesError(422, "invalid_strength", "strength: число от 0 до 1")
    if source is None:
        raise ImagesError(422, "invalid_strength", "strength применим только с source_image")
    return value


def progress_of(row: sqlite3.Row, steps_default: int | None = None) -> dict:
    """Phase, step and percent, plus an ETA measured from real sampling intervals.

    The ETA is stored when step events arrive; a single point measures nothing, so
    it appears from the second step on and never includes model loading. A UI that
    receives no ETA must not invent a clock.
    """
    steps = row["steps"] or steps_default or 1
    step = min(row["step"] or 0, steps)
    percent = 100 if row["state"] == "completed" else round(100 * step / steps)
    progress = {"phase": row["phase"] or row["state"], "step": step, "steps": steps, "percent": percent}
    if row["state"] == "running" and row["eta_seconds"] and row["eta_seconds"] > 0:
        progress["eta_seconds"] = int(row["eta_seconds"])
    return progress


# ---------------------------------------------------------------------- service


class Images:
    def __init__(self, root: Path, image_slot=None):
        self.image_slot = image_slot
        self.root = Path(root)
        self.files = self.root / "images"
        self.files.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.db = self.root / "images.sqlite"
        self.token_file = Path(os.environ.get("ENKI_HUB_IMAGES_TOKEN_FILE", "/etc/enki-hub/images.token"))
        self.lock = threading.RLock()
        # Latest intermediate frame per job, in memory only: it is a few tens of
        # kilobytes of JPEG that mean nothing once the finished PNG exists.
        self._previews: "dict[str, bytes]" = {}
        self.pending: "queue.Queue[str]" = queue.Queue()
        self.current: str | None = None
        self.current_prompt: str | None = None
        self._stopping = threading.Event()
        self._init_db()
        self._worker_thread = threading.Thread(target=self._worker, name="enki-images-worker", daemon=True)
        self._worker_thread.start()

    def stop(self, timeout: float = 5.0) -> bool:
        """Stop accepting queued work and wait briefly for the owned worker to exit."""
        self._stopping.set()
        self.pending.put("")
        self._worker_thread.join(timeout=max(0.0, timeout))
        return not self._worker_thread.is_alive()

    # ---------- storage ----------
    def _connect(self) -> sqlite3.Connection:
        connection = sqlite3.connect(self.db, timeout=10)
        connection.row_factory = sqlite3.Row
        return connection

    @contextlib.contextmanager
    def _connection(self):
        """Commit/rollback and always release SQLite's file handle (notably on Windows)."""
        connection = self._connect()
        try:
            with connection:
                yield connection
        finally:
            connection.close()

    def _init_db(self):
        with self._connection() as connection:
            connection.executescript("""
            PRAGMA journal_mode=WAL;
            CREATE TABLE IF NOT EXISTS jobs(
                id TEXT PRIMARY KEY, state TEXT, created REAL, started REAL, finished REAL,
                mode TEXT, width INTEGER, height INTEGER, seed INTEGER,
                phase TEXT, step INTEGER, steps INTEGER, prompts TEXT, images TEXT,
                error_code TEXT, error_message TEXT, request TEXT);
            CREATE INDEX IF NOT EXISTS jobs_created ON jobs(created);
            """)
            # Additive migration: interval-based ETA bookkeeping for a running job.
            columns = {row[1] for row in connection.execute("PRAGMA table_info(jobs)")}
            for column, kind in (("sampling_started", "REAL"), ("sampling_last", "REAL"),
                                 ("sampling_step", "INTEGER"), ("eta_seconds", "INTEGER"),
                                 ("model", "TEXT")):
                if column not in columns:
                    connection.execute(f"ALTER TABLE jobs ADD COLUMN {column} {kind}")
            connection.execute("UPDATE jobs SET state='failed', error_code='interrupted', "
                               "error_message='Hub перезапущен во время генерации' "
                               "WHERE state IN ('queued','running')")
        os.chmod(self.db, 0o600)

    def _insert(self, job_id: str, *, state: str, mode: str, width: int, height: int, seed: int,
                steps: int, prompts: list[str], model: str, request: dict) -> None:
        """One place that writes a job row, so the column list cannot drift."""
        placeholders = ", ".join("?" for _ in JOB_COLUMNS)
        values = {"id": job_id, "state": state, "created": time.time(), "mode": mode, "width": width,
                  "height": height, "seed": seed, "phase": state, "step": 0, "steps": steps,
                  "prompts": json.dumps(prompts, ensure_ascii=False), "images": "[]",
                  "model": model, "request": json.dumps(request, ensure_ascii=False)}
        with self.lock, self._connection() as connection:
            connection.execute(
                f"INSERT INTO jobs({', '.join(JOB_COLUMNS)}) VALUES({placeholders})",
                tuple(values[column] for column in JOB_COLUMNS))

    def _trim(self):
        with self._connection() as connection:
            stale = connection.execute(
                "SELECT id FROM jobs ORDER BY created DESC LIMIT -1 OFFSET ?", (KEEP_JOBS,)).fetchall()
            for row in stale:
                connection.execute("DELETE FROM jobs WHERE id=?", (row["id"],))
        for row in stale:
            folder = self.files / row["id"]
            if folder.is_dir():
                for child in folder.iterdir():
                    child.unlink(missing_ok=True)
                folder.rmdir()

    def _row(self, job_id: str) -> sqlite3.Row:
        with self._connection() as connection:
            row = connection.execute("SELECT * FROM jobs WHERE id=?", (job_id,)).fetchone()
        if row is None:
            raise ImagesError(404, "job_not_found", "Задача не найдена")
        return row

    def _remember_preview(self, job_id: str, frame: bytes) -> None:
        """Keep the newest intermediate frame while the job is still alive."""
        image = preview_jpeg(frame)
        if not image:
            return
        with self.lock:
            if self._state(job_id) not in ("queued", "running"):
                return
            self._previews[job_id] = image

    def preview(self, job_id: str) -> bytes:
        with self.lock:
            image = self._previews.get(job_id)
        if not image:
            raise ImagesError(404, "preview_missing", "Промежуточного кадра ещё нет")
        return image

    def _view(self, row: sqlite3.Row) -> dict:
        images = json.loads(row["images"] or "[]")
        view = {
            "id": row["id"],
            "state": row["state"],
            "mode": row["mode"],
            "model": model_of(row).id,
            "created_at": row["created"],
            "started_at": row["started"],
            "finished_at": row["finished"],
            "progress": progress_of(row, model_of(row).steps(self._request_of(row).get("quality"))),
            "width": images[0].get('width', row['width']) if images else row['width'],
            "height": images[0].get('height', row['height']) if images else row['height'], "seed": row["seed"],
            "images": [{**image, "url": f"/api/images/jobs/{row['id']}/images/{image['name']}"} for image in images],
        }
        # Clients poll a preview only after the service says one exists, so the
        # interface does not spend a request per second on jobs that never send one.
        with self.lock:
            if row["id"] in self._previews:
                view["progress"]["preview"] = True
        if row["state"] == "failed":
            view["error"] = {"code": row["error_code"], "message": row["error_message"]}
        return view

    @staticmethod
    def _request_of(row: sqlite3.Row) -> dict:
        return json.loads(row["request"] or "{}")

    # ---------- auth ----------
    def _token(self) -> str:
        return self.token_file.read_text().strip()

    def authorize(self, headers) -> None:
        if not hmac.compare_digest(headers.get("Authorization", ""), "Bearer " + self._token()):
            raise ImagesError(401, "unauthorized", "Нужен API-ключ генератора")

    # ---------- public ----------
    def health(self) -> dict:
        """Readiness plus the contract clients clamp their own inputs against.

        The engine is asked live: 'ready' only ever means ComfyUI answered."""
        engine, status = {}, "degraded"
        try:
            stats = _json_request("/system_stats", timeout=8)
            device = next(d for d in stats.get('devices', []) if d.get('name') and
                          d.get('type', 'cuda') == 'cuda' and d.get('vram_total', 0) > 0)
            engine = {"name": "ComfyUI", "device": device.get("name"),
                      "vram_total_mib": round((device.get("vram_total") or 0) / 2**20),
                      "vram_free_mib": round((device.get("vram_free") or 0) / 2**20)}
            status = "ready"
        except Exception:  # noqa: BLE001 - health must answer even when ComfyUI is down
            engine = {"name": "ComfyUI", "device": None, "error": "engine_unavailable"}
        with self.lock:
            running = 1 if self.current else 0
            pending = self.pending.qsize()
        default = MODELS[DEFAULT_MODEL]
        return {
            "status": status,
            "model": default.limits(),
            "defaults": {TEXT_TO_IMAGE: DEFAULT_MODEL, IMAGE_EDIT: DEFAULT_MODEL},
            "alpha_modes": ["cutout", "isolate"],
            "models": [model.summary() for model in MODELS.values()],
            "engine": engine,
            "queue": {"pending": pending, "running": running},
        }

    def submit(self, data: dict) -> dict:
        request = validate_request(data)
        job_id = str(uuid.uuid4())
        self._insert(job_id, state="queued", mode=request.mode, width=request.width,
                     height=request.height, seed=request.seed, steps=request.steps,
                     prompts=request.prompts, model=request.model.id, request=request.as_dict())
        if request.source is not None:
            folder = self.files / job_id
            folder.mkdir(parents=True, exist_ok=True, mode=0o700)
            (folder / "source.png").write_bytes(request.source)
        # The job is published only after the commit: the worker must never see a
        # row that does not exist yet.
        self.pending.put(job_id)
        self._trim()
        return self.job(job_id)

    def warmup(self, data: dict) -> dict:
        """Load a model into the engine now and report progress as a job.

        A switch is a real one-step generation: it loads the same weights through
        the same graph, so the next request does not pay the load time. Warm-up
        jobs stay out of the job list; their progress is read by id.
        """
        if not isinstance(data, dict):
            raise ImagesError(400, "invalid_body", "Нужен JSON-объект")
        model = resolve_model(data.get("model"))
        job_id = str(uuid.uuid4())
        request = {"prompt": "warmup", "items": [], "width": 256, "height": 256, "seed": 1,
                   "strength": None, "source": False, "quality": model.default_quality,
                   "variants": 1, "model": model.id, "warmup": True}
        self._insert(job_id, state="queued", mode="warmup", width=256, height=256, seed=1,
                     steps=1, prompts=["warmup"], model=model.id, request=request)
        self.pending.put(job_id)
        return self.job(job_id)

    def job(self, job_id: str) -> dict:
        return self._view(self._row(job_id))

    def jobs(self, state: str | None = None, limit: int = 20) -> dict:
        limit = max(1, min(100, int(limit)))
        with self._connection() as connection:
            if state:
                if state not in STATES:
                    raise ImagesError(422, "invalid_state", "state: " + ", ".join(STATES))
                rows = connection.execute("SELECT * FROM jobs WHERE state=? ORDER BY created DESC LIMIT ?",
                                          (state, limit)).fetchall()
            else:
                rows = connection.execute("SELECT * FROM jobs WHERE mode != 'warmup' "
                                          "ORDER BY created DESC LIMIT ?", (limit,)).fetchall()
        return {"items": [self._view(row) for row in rows]}

    def metadata(self, job_id: str) -> dict:
        """What actually produced this job, read back through the same spec that
        validated it. An unknown preset in an old row falls back to the default
        instead of failing, because metadata must stay readable."""
        row = self._row(job_id)
        request = self._request_of(row)
        model = model_of(row)
        quality = request.get("quality") if model.has_quality(request.get("quality") or "") \
            else model.default_quality
        return {"id": row["id"], "state": row["state"], "request": request,
                "inference": {"model": model.id, "quality": quality,
                              "steps": row["steps"] or model.steps(quality),
                              "guidance": model.guidance(quality), "sampler": model.sampler},
                "images": json.loads(row["images"] or "[]")}

    def cancel(self, job_id: str) -> dict:
        with self.lock:
            row = self._row(job_id)
            if row["state"] == "running" and self.current == job_id and self.current_prompt:
                # Interrupt this prompt only; ComfyUI may also be serving other clients.
                try:
                    _json_request("/interrupt", {"prompt_id": self.current_prompt}, timeout=15)
                except Exception:  # noqa: BLE001 - ComfyUI may be idle already
                    pass
            if row["state"] in ("queued", "running"):
                self._update(job_id, state="cancelled", phase="cancelled", finished=time.time())
        return self.job(job_id)

    def image_path(self, job_id: str, name: str) -> Path:
        if "/" in name or "\\" in name or name.startswith("."):
            raise ImagesError(404, "image_not_found", "Изображение не найдено")
        row = self._row(job_id)
        if name not in [image["name"] for image in json.loads(row["images"] or "[]")]:
            raise ImagesError(404, "image_not_found", "Изображение не найдено")
        path = self.files / job_id / name
        if not path.is_file():
            raise ImagesError(404, "image_not_found", "Изображение не найдено")
        return path

    # ---------- worker ----------
    def _worker(self):
        while True:
            job_id = self.pending.get()
            try:
                if not job_id and self._stopping.is_set():
                    return
                self._run(job_id)
            except ImagesError as error:
                self._fail(job_id, error.code, error.message)
            except Exception as error:  # noqa: BLE001 - one bad job must not stop the worker
                self._fail(job_id, "generation_failed", str(error)[:400])
            finally:
                with self.lock:
                    self.current = None
                    self.current_prompt = None
                self.pending.task_done()

    def _update(self, job_id: str, **fields):
        if not fields:
            return
        assignments = ", ".join(f"{key}=?" for key in fields)
        with self._connection() as connection:
            connection.execute(f"UPDATE jobs SET {assignments} WHERE id=?", (*fields.values(), job_id))
        if fields.get("state") in ("completed", "failed", "cancelled"):
            with self.lock:
                self._previews.pop(job_id, None)

    def _fail(self, job_id: str, code: str, message: str):
        # A cancelled job stays cancelled: an engine error after interrupt must not rewrite it.
        if self._row(job_id)["state"] == "cancelled":
            return
        self._update(job_id, state="failed", phase="failed", finished=time.time(),
                     error_code=code, error_message=message)

    def _state(self, job_id: str) -> str:
        return self._row(job_id)["state"]

    def _run(self, job_id: str):
        with self.lock:
            row = self._row(job_id)
            if row["state"] == "cancelled":
                return
            self.current = job_id
            self.current_prompt = None
            self._update(job_id, state="running", started=time.time(), phase="prepare", step=0)
        def cancelled():
            return self._state(job_id) == 'cancelled' or self._stopping.is_set()
        with (self.image_slot(cancelled) if self.image_slot else contextlib.nullcontext()):
            if not cancelled():
                self._render(job_id, row)

    def _render(self, job_id, row):
        prompts = json.loads(row["prompts"] or "[]")
        request = self._request_of(row)
        (self.files / job_id).mkdir(parents=True, exist_ok=True, mode=0o700)
        image_name = None
        if request.get("source"):
            self._update(job_id, phase="upload")
            image_name = _upload_png(f"source-{job_id[:8]}.png", (self.files / job_id / "source.png").read_bytes())
        # `strength` reaches the graph as a measured mix with the reference latent
        # (ModelSpec.graph); without a source image it stays what validation guarantees,
        # that is nothing at all.
        produced = []
        for index, prompt in enumerate(prompts, start=1):
            png = self._generate_with_retry(row, request, prompt, job_id, index, image_name)
            name = f"image-{index:02d}.png"
            (self.files / job_id / name).write_bytes(png)
            width, height = png_size(png) or (row['width'], row['height'])
            produced.append({"name": name, "prompt": prompt, "seed": row["seed"] + index - 1,
                             "width": width, "height": height, "bytes": len(png)})
            self._update(job_id, images=json.dumps(produced, ensure_ascii=False))
        if self._state(job_id) == "cancelled":
            return
        self._update(job_id, state="completed", phase="done",
                     step=self._row(job_id)["steps"], finished=time.time())

    def _generate_with_retry(self, row, request, prompt, job_id, index, image_name) -> bytes:
        """Generate one image; after an out-of-memory failure, free the engine and
        try the same prompt exactly once. A second failure is the job's error."""
        try:
            return self._generate(row, request, prompt, job_id, index, image_name)
        except ImagesError as error:
            if not is_out_of_memory(error.message):
                raise
            self._update(job_id, phase="prepare")
            free_engine_memory()
            return self._generate(row, request, prompt, job_id, index, image_name)

    def _generate(self, row, request, prompt, job_id, index, image_name) -> bytes:
        model = model_of(row)
        quality = request.get("quality")
        # A warm-up is one step: enough to prove the weights are resident, and its
        # image is a by-product that is never shown.
        isolate = prompt == '@isolate'
        cutout = prompt.startswith('@cutout ')
        if cutout:
            prompt = prompt[len('@cutout '):].strip()
        steps = 1 if request.get("warmup") or isolate else model.steps(quality)
        graph = model.graph(width=row["width"], height=row["height"], seed=row["seed"] + index - 1,
                            prompt=prompt, cfg=model.guidance(quality), reference=image_name,
                            strength=request.get("strength"))
        if isolate or cutout:
            if isolate:
                graph = {key: graph[key] for key in ('load', 'save')}
            image = ['load' if isolate else 'decode', 0]
            graph['segment'] = {'class_type':'LoadBackgroundRemovalModel',
                                'inputs':{'bg_removal_name':'birefnet.safetensors'}}
            graph['matte'] = {'class_type':'RemoveBackground',
                              'inputs':{'bg_removal_model':['segment',0], 'image':image}}
            # ComfyUI alpha input is a transparency mask, not opacity.
            graph['inverse'] = {'class_type':'InvertMask', 'inputs':{'mask':['matte',0]}}
            graph['rgba'] = {'class_type':'JoinImageWithAlpha', 'inputs':{'image':image, 'alpha':['inverse',0]}}
            graph['save']['inputs']['images'] = ['rgba',0]
        if request.get('warmup'):
            # The progress reader's step count does not change ComfyUI's graph.
            graph['sigmas']['inputs']['sigmas'] = '1.0, 0'
        client_id = f"hub-{job_id[:8]}"
        prompt_id = self._submit_graph(job_id, graph, client_id)
        entry = self._watch(job_id, prompt_id, client_id, steps)
        return self._png_of(entry)

    def _submit_graph(self, job_id: str, graph: dict, client_id: str) -> str:
        if self._state(job_id) == "cancelled":
            raise ImagesError(409, "cancelled", "Задача отменена")
        submitted = _json_request("/prompt", {"prompt": graph, "client_id": client_id})
        prompt_id = submitted.get("prompt_id")
        if not prompt_id:
            raise ImagesError(502, "engine_rejected", "ComfyUI не принял задачу")
        with self.lock:
            cancelled = self._state(job_id) == "cancelled"
            if not cancelled:
                self.current_prompt = prompt_id
        if cancelled:
            try:
                _json_request("/interrupt", {"prompt_id": prompt_id}, timeout=15)
            except Exception:  # noqa: BLE001 - cancellation remains authoritative
                pass
            raise ImagesError(409, "cancelled", "Задача отменена")
        return prompt_id

    def _on_step(self, job_id: str, step: int, steps: int) -> None:
        """ETA from the interval between consecutive step events, never from a
        single point and never including model loading."""
        now = time.time()
        with self.lock:
            current = self._row(job_id)
            previous_at, previous_step = current["sampling_last"], current["sampling_step"]
            eta = current["eta_seconds"]
            if previous_at and previous_step and step > previous_step and step < steps:
                per_step = (now - previous_at) / (step - previous_step)
                if per_step > 0:
                    eta = max(1, round(per_step * (steps - step)))
            self._update(job_id, phase="sampling", step=step, steps=steps, sampling_last=now,
                         sampling_step=step, eta_seconds=eta,
                         sampling_started=current["sampling_started"] or now)

    def _watch(self, job_id: str, prompt_id: str, client_id: str, steps: int) -> dict:
        """Follow the engine until this prompt has a history entry, reporting real
        step counters on the way. Returns the entry; the PNG comes from it directly."""
        reader = ProgressSocket(prompt_id, client_id,
                                lambda step, total: self._on_step(job_id, step, total),
                                lambda frame: self._remember_preview(job_id, frame)).start()
        deadline = time.time() + 1800
        try:
            while time.time() < deadline:
                entry = _json_request(f"/history/{prompt_id}", timeout=30).get(prompt_id)
                if entry is not None:
                    return entry
                if self._state(job_id) == "cancelled":
                    raise ImagesError(409, "cancelled", "Задача отменена")
                time.sleep(1)
            raise ImagesError(504, "engine_timeout", "ComfyUI не завершил задачу за 30 минут")
        finally:
            reader.stop.set()

    @staticmethod
    def _png_of(entry: dict) -> bytes:
        if (entry.get("status") or {}).get("status_str") == "error":
            raise ImagesError(502, "engine_error", "ComfyUI вернул ошибку генерации")
        outputs = [image for output in (entry.get("outputs") or {}).values() for image in output.get("images", [])]
        if not outputs:
            raise ImagesError(502, "engine_empty", "ComfyUI не вернул изображение")
        image = outputs[0]
        query = urllib.parse.urlencode({"filename": image["filename"],
                                        "subfolder": image.get("subfolder", ""),
                                        "type": image.get("type", "output")})
        return _binary_request(f"/view?{query}")

    # ---------- HTTP ----------
    def handle(self, handler, action: str):
        try:
            self.authorize(handler.headers)
            parts = [part for part in action.split("/") if part]
            query = urllib.parse.parse_qs(urllib.parse.urlsplit(handler.path).query)
            body = self._body(handler)
            method = handler.command
            if parts in ([], ["health"]) and method == "GET":
                return handler.respond(200, self.health())
            if parts == ['pose'] and method == 'POST':
                return handler.respond(200, pose_request(body))
            if parts == ["jobs"] and method == "POST":
                return handler.respond(201, self.submit(body))
            if parts == ["model"] and method == "POST":
                return handler.respond(202, self.warmup(body))
            if parts == ["jobs"] and method == "GET":
                return handler.respond(200, self.jobs((query.get("state") or [None])[0],
                                                      (query.get("limit") or [20])[0]))
            if len(parts) == 2 and parts[0] == "jobs":
                if method == "GET":
                    return handler.respond(200, self.job(parts[1]))
                if method == "DELETE":
                    return handler.respond(200, self.cancel(parts[1]))
            if len(parts) == 4 and parts[0] == "jobs" and parts[2] == "images" and method == "GET":
                path = self.image_path(parts[1], urllib.parse.unquote(parts[3]))
                return handler.respond(200, path.read_bytes(), "image/png")
            if len(parts) == 3 and parts[0] == "jobs" and parts[2] == "metadata" and method == "GET":
                return handler.respond(200, self.metadata(parts[1]))
            if len(parts) == 3 and parts[0] == "jobs" and parts[2] == "preview" and method == "GET":
                return handler.respond(200, self.preview(parts[1]), "image/jpeg")
            raise ImagesError(404, "not_found", "Маршрут не найден")
        except ImagesError as error:
            handler.close_connection = True
            return handler.respond(error.status, {"error": {"code": error.code, "message": error.message}})
        except ValueError:
            return handler.respond(400, {"error": {"code": "invalid_json", "message": "Некорректный JSON"}})

    @staticmethod
    def _body(handler) -> dict:
        length = int(handler.headers.get("Content-Length", "0") or 0)
        if length > MAX_BODY:
            raise ImagesError(413, "body_too_large", "Тело запроса слишком велико")
        if not length:
            return {}
        return json.loads(handler.rfile.read(length) or b"{}")
