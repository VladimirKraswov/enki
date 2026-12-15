# Images in Enki

Settings → **Генерация изображений**: enabled switch, base service URL, OS-vault API key and a read-only connection check (`GET /health`). One model (Qwen-Image 2.1 Turbo) serves both modes; the model selector shows what the service reports, so adding a model later needs no UI change. Source defaults contain only the LAN endpoint, no secret. Local operator provisioning can place a private 0600 `image-api.bootstrap` beside `image-generation.json`; installed Enki imports it into its own OS vault on first use and removes the temporary file. Existing keys are preserved. This is not a release credential and must never enter Git/Hub packets.

The automatic status and model list belong to the **saved** URL and key. Testing an
unsaved URL or key shows a separate draft result and cannot replace the saved
status or start warming models on that connection. Saving rechecks the connection,
even if the generator stays enabled and the presence of the key does not change.
An unexpected health status is shown as unconfirmed readiness, not as proof that
ComfyUI is down.

## Layered movement (2.0.283)

`$.image.animate` uses independent upper/lower arm rotations, a rigid head, proportional stride, separate soles and a near/far draw order. `near:'right'` (default) or `'left'` refers to the source image. `armWidth` is the fraction per side, default 0.205, maximum 0.28; zero pins inseparable arms to the chest. When legs touch, use a confirmed `hip` and `split` or verified pose. Check warnings for an estimated seam and detached fragments. A silhouette is not a set of hidden anatomical layers: a prop or a fully hidden limb may require a separate reference. No auto-regeneration.

For side walking/running use `floor(distance / scale * clip.frames / clip.cycle_px) % clip.frames` with absolute ground travel and uniform display scale. This is a nominal planted-foot distance, not a guarantee for arbitrary terrain. Avoid playing duplicate endpoints when switching jump → fall → land → idle. Existing sheets are immutable; regenerate clips to use the new renderer.

## Pose and export (2.0.282)

`$.image.pose({source:'latest'})` sends a 192×192 RGB thumbnail of an isolated RGBA PNG to authenticated Hub `POST /pose`. The fixed-size tensor goes to the existing ComfyUI HTTP listener over the private LAN; no job history entry. Cache: one detection per last source digest in this session. `animate({pose:true})` uses 12 body points from 17 MoveNet landmarks if sufficiently confident and in upright order. `joints:{leftKnee:[x,y]}` uses original pixel coordinates. Uncertain stylised figures show an orange outline proposal, not a validated pose. Confirm or adjust, then copy coordinates to the chat. `restore:true` only mirrors small transparent gaps bracketed by visible pixels, never invents an entire limb. `clean:false` disables the saturated border-spill heuristic. No change to originals. Same-turn @isolate on a verified already isolated latest result reuses its job.

Install `services/strata/enki_pose.py` as a ComfyUI custom node with `ENKI_POSE_HUB_IP` set to the trusted Hub address. Only that peer can call `/enki/pose-v1`. Under the service account use `~/enki-pose-v1/lightning.onnx` from [Xenova/MoveNet SinglePose Lightning](https://huggingface.co/Xenova/movenet-singlepose-lightning) revision `ed0f314bb7356fd1dbf1e4f52c2d40791bf6534f` (Apache-2.0, digest pinned in extension), ONNX Runtime 1.23.2 CPU under `~/enki-pose-v1/libs`. No user path or user code is evaluated. Ordinary sprite animation remains local without pose or restoration options.

Desktop player exports through a native save dialog: animated WebP lossless, GIF (binary alpha), or ZIP for Spine 4.2 (one root, one slot, attachment timeline + PNG frames; no mesh, not a .spine binary). The selected FPS controls timing. Not qualified in the proprietary editor.

## Local sprite motion (2.0.281)

The bundled `game-sprite-motion` skill covers planning, preparation and in-game checks. Call `return await $.image.animate({source:'latest', motions:['idle','walk','run','jump','fall','land'], size:96, frames:8, fps:12})` **before** generating the background. Use an upright isolated biped (non-interlaced 8-bit RGBA PNG), arms down and feet visibly separated. An explicit `attachment:1`–`attachment:4` is also accepted. `view:'side'` selects horizontal foot travel instead of the default front view. `hip`, `shoulder`, `split` are optional fractions of visible bounds. This is a cutout deformation rig, not pose estimation or reconstruction of hidden anatomy. Jump height comes from the game.

One call returns up to six ordinary local PNG files with `clip` metadata: square cell 32–256, 4–12 cells left to right (≤2048 px total), playback 2–30 FPS, anchor and loop flag. Code Mode passes at most one strip to Vision. No HTTP generation, no replacement of `latest`, no agent loop. Two distinct local builds per message; identical parameters reuse immutable files. Local sheets are not uploaded to Hub; use them on the originating host. In chat use play/pause, step, seek and FPS controls; playback stops off screen. The older manual PNG studio remains separate.

`return await $.image.audit({source:'attachment:1',frames:8,loop:true})` checks equal horizontal cells for empty frames, clipping, adjacent changes, opposite lower silhouettes, area and wrap discontinuities. These are heuristics, not proof of foot contact, anatomy or quality. For generated @cutout and @isolate images the PNG client checks the matte itself rather than just its colour type.

## HD and isolated objects (2.0.280)

`preset:'hd'` samples 1536×1024 directly, not through the PNG scaler. Above 1,048,576 pixels only a single fast text-to-image request is allowed. Maximum area 1,572,864. The client checks the live contract before reserving the job.

When `alpha_modes` is advertised, prefix the prompt with `@cutout ` to segment the generated image, or use `edit('@isolate',{source:'latest'})` on a photo or existing character. The latter uses only LoadImage → BiRefNet → inverted transparency mask → JoinImageWithAlpha → SaveImage, not a diffusion redraw. This preserves the underlying colours including hidden background pixels: **not suitable for privacy redaction**. Inspect edges on the checkerboard. Exported RGBA uses an alpha channel; α is a file property, not a quality verdict. The client accepts original PNGs up to 8 MiB, sides up to 2048. The studio can crop transparent margins for assets; walk and jump use four poses from a single cutout, not generative motion. Walk assumes two visible legs. Tune the hip and split sliders.

Server prerequisite: ComfyUI built-in background nodes and `models/background_removal/birefnet.safetensors` from [Comfy-Org/BiRefNet](https://huggingface.co/Comfy-Org/BiRefNet) (MIT), revision `884af709e9b795d89dafbf97f29c8d6a2386f5c6`, SHA-256 `9ab37426bf4de0567af6b5d21b16151357149139362e6e8992021b8ce356a154`. No custom node or remote code. The server model registry still describes the underlying generator; isolation is a postprocess-only request.

## Chat studio and review (2.0.279)

Code Mode `draw` / `generate` accept `preset` instead of dimensions: `draft` 512, `detail` 1024, `icon` and `sprite` 512 with a contrasting solid background. The client requests balanced for edits when the server advertises best as its default; explicit best requires agreement. Hub only reports ready with GPU memory. Warmup sends one actual sigma interval; normal requests retain all eight. New PNGs report their IHDR dimensions and variant seeds.

`draw` and `get` default to returning the first PNG of the current request to a Vision-capable model outside JSON. Explicit false opts out. The existing atomic limit is two jobs per user message; there is no second agent. Check only explicit requirements. A concrete discrepancy merits at most one correction; pass `correction_reason` in plain Russian. The card compares two linked results in the same turn, never unrelated jobs. Receipt of pixels is not a quality verdict.

**Студия PNG** works on a copy. Use a contrasting flat background and check the transparency grid: chroma key affects matching colours everywhere, not semantic segmentation. Choose an icon or a nearest-neighbour sprite, change a colour with the eyedropper, or play/export a four-frame vertical bob in a horizontal PNG strip. This is not generative motion. A 2048 px export scales existing pixels, not native 2K inference. No extra GPU jobs. Original export stays byte-exact.

## In chat

The image card keeps its canvas during queueing, generation and PNG delivery.
Step count, percentage and time remaining are shown only when reported by the
service. An intermediate frame is marked as a draft and stays visible until the
final images arrive. A lost cancellation response is not treated as a cancelled
job; the card keeps tracking it without resending the cancellation automatically.

Open a result to view the original, zoom or browse a set with the arrow keys.
**Сохранить PNG…** opens the desktop save dialog and writes a byte-for-byte copy
without changing or recompressing the original. A thumbnail failure can be
retried without starting another generation. Reduced motion disables shimmer
and fades without hiding status or progress.

## The service

`<endpoint>` is the Hub's authenticated image route: `https://192.168.31.223:8443/api/images` — the
application default since 2.0.170 (devices whose address was still the untouched old default are
moved to it once, on start; a manually chosen address is never rewritten). The Hub answers HTTPS
with a private CA, and the image client trusts it through the certificate stored in the Hub
connection settings. Native health checks, model warm-up, jobs, previews, and the image MCP / Code
Mode host use the anchor only for the configured HTTPS origin (scheme, host and port). The
JavaScript sandbox receives neither the key nor the anchor. On a TLS failure, verify Hub pairing,
certificate and URL; the app never falls back to the CT201 HTTP mirror and never replays a `POST`
after a connection drop. Explicitly saved local HTTP URLs remain supported for compatibility.
When moving to another origin, enter its own key (or explicitly clear the old key when saving).
Reconnect Code Mode or the image MCP after changing the address, key or Hub connection settings.
The Hub CT206 `enki-hub` is the only gateway and calls ComfyUI on **VM 5400 `v100-inference`** (`192.168.31.96:8188`), a Tesla V100-SXM2-32GB. Text-to-image and image editing both run **Qwen-Image 2.1 Turbo** (7.1B, Qwen3-VL-8B text encoder; BF16 unet 14.2 GB + int8 encoder 9.35 GB + 0.7 GB VAE). It is the only model installed on this GPU; the `model` field stays in the API so another model can be added without a breaking change. All `/api/images` routes require `Authorization: Bearer <token>`:

- `GET /health` → `{status: ready|degraded, model:{id,title,steps,multiple,max_side,max_pixels,max_items,modes}, engine:{name,device,vram_total_mib,vram_free_mib}, queue:{pending,running}}`;
- `POST /jobs` → **201** job. Body: `prompt`, `width`, `height`, `seed`, `items[]` (≤8), `source_image.data_base64`, `strength` 0…1. Unknown fields are ignored;
- `GET /jobs/{id}` → job with `state`, `progress:{phase,step,steps,percent,eta_seconds?,preview?}`, `images[]` and `error` when failed;
- `GET /jobs?state=&limit=` — recent jobs;
- `DELETE /jobs/{id}` — cancel a queued or running job (the Hub interrupts ComfyUI);
- `GET /jobs/{id}/images/{name}` — PNG;
- `GET /jobs/{id}/preview` — the newest intermediate frame as `image/jpeg` while the job samples, `404 preview_missing` when there is none;
- `GET /jobs/{id}/metadata` — request and inference parameters.

Models (`models` in `/health`, `model` in the job body; a job remembers its model):

| id | modes | presets (vendor 8-step sigma schedule, euler) | measured 1024² |
|---|---|---|---|
| `qwen-image-2.1-turbo` | text-to-image, image-edit | `fast` CFG 1 · `balanced` CFG 4 · `best` CFG 8 | 21.9 s warm, 38.1 s cold |

Vendor recipes are per mode: text-to-image defaults to `fast` (CFG 1) and an edit defaults to `best` (CFG 8),
which holds the reference much closer than CFG 1 (structural correlation 0.41 vs 0.27). Steps come from the
model's own `ManualSigmas` schedule, so a preset changes CFG only. A generation also passes through the vendor
`QwenImage21Cache` node (device `auto`, lossless storage), which keeps the model prefix warm between jobs.

Settings → «Модель» lists what `/health` reports and warms the chosen one through `POST /model`: a one-step job,
so the switch shows real phases and percent instead of a spinner. The saved choice (`default_model`) is sent with
each request unless the tool names another model. A model that cannot edit refuses `source_image` with
`model_does_not_edit` instead of ignoring the reference.

Sampling presets (`quality` in the job body, `qualities` in `/health`):

| preset | what it does | time (1024², V100) |
|---|---|---|
| `fast` (default for text-to-image) | vendor turbo recipe: CFG 1, 8 steps | ~22 s warm |
| `balanced` | CFG 4: stronger instruction at twice the cost per step | ~26 s warm |
| `best` (default for an edit) | CFG 8, the vendor's editing recipe | ~31 s warm |

Measured through the Hub gateway on this V100 (`--fp16-unet`, `--fp16-text-enc`):

| run | wall time | notes |
|---|---|---|
| t2i 1024², CFG 1, cold | 38.1 s | first job after an engine restart: 14.2 GB unet + 9.35 GB encoder load |
| t2i 1024², CFG 1, warm | 21.9 s | steady state |
| edit 1024², CFG 8, warm | 30.7 s | reference latent from the encoder, no model reload |
| warm-up job (`POST /model`) | 3.2 s | model already resident; a real switch costs 13–30 s |
| VRAM in use | 21.9 GiB of 32.8 | engine idle keeps the weights until another job frees them |
| runtime check | `torch 2.14.1+cu130` | `arch_list` has **no sm_70**: this VM runs the `volta-forever` shim (device reports capability 7,5), so timings are not native-Volta numbers |

Engine flags (`/etc/systemd/system/comfyui.service`): `--fp16-unet --fp16-text-enc
--use-pytorch-cross-attention --reserve-vram 1 --preview-method latent2rgb`. Volta has fp16 tensor cores
and no bf16/fp8 hardware, so the unet and the int8 encoder compute in fp16 and attention uses PyTorch
SDPA (no flash-attn on sm_70). Intermediate frames are decoded from the latent directly because no TAESD
decoder exists for this latent space: measured on a 512² job, the frames already carry the colours of the
finished picture (share of red pixels 63…66% against 66% in the result), which is why the interface shows
them as a draft.
**`--fp32-vae` breaks this box**: the VAE decodes through cuDNN conv3d and fails with
`CUDNN_STATUS_EXECUTION_FAILED_CUDART` under the shim, so the VAE keeps the engine default.

An out-of-memory failure is retried exactly once: the Hub asks ComfyUI `POST /free`
(unload models, free VRAM) and reruns the same prompt; a second OOM fails the job with
the engine message, and non-memory errors are never retried.

`variants` (1–4) renders the same prompt one seed apart for a choice. `best` is the raw server default for edits (see client policy above): on this model it is 8 steps at CFG 8, about 31 s.

States: `queued → running → completed | failed | cancelled`. Progress is real: step counters arrive from ComfyUI over its WebSocket, so `sampling 1/8 … 8/8` and percent are actual sampling, not a timer. `eta_seconds` appears from the second step on: the Hub divides the measured interval between the last two step events by the remaining steps. It is absent before the first interval (a single point measures nothing) and is never derived from a wall clock in the UI. While sampling, ComfyUI also pushes coarse pictures of
the canvas: the Hub keeps the newest one in memory per job, sets `progress.preview` in the job view and
serves the bytes at `/jobs/{id}/preview`. That flag is what tells a client to ask, so a device whose engine
sends no frames makes no preview requests at all, and a stored frame is dropped as soon as the job reaches
a terminal state — next to the finished PNG a draft means nothing. Limits: sides 256–1536, multiples of 16, `width×height ≤ 1048576` (except single fast HD, see above), prompt ≤ 2000 characters, source ≤ 8 MiB.

## Code layout: one contract per layer

The same facts (model files, limits, presets, engine flags) used to be repeated in
four places. After the refactor each has exactly one owner, and tests fail when a
layer stops agreeing with its neighbour.

| Слой | Где живёт контракт | Что его охраняет |
|---|---|---|
| Движок на V100 | `services/v100/comfyui/comfyui.service` (флаги запуска) и `vendor.json` (файлы моделей, адреса, запрещённые флаги) | `services/hub/tests/test_vendor_contract.py`: имена файлов, флаги unit и адрес движка сверяются с реестром Hub |
| Сервис Hub | `services/hub/images.py`: `ModelSpec` — один объект на модель (лимиты, пресеты, файлы, сигмы, граф ComfyUI), `validate_request` — чистая валидация тела запроса, `Images` — очередь и HTTP | `services/hub/tests/test_images.py`: лимиты берутся из модели задания, а не из «текущей по умолчанию»; `JOB_COLUMNS` сверяется с реальной таблицей; метаданные старых строк читаются после переименования пресета |
| Клиент Enki | `src-tauri/resources/shared/image-generation-http.mjs` (транспорт и формулировки ошибок), `-png.mjs` (что считается PNG и куда он кладётся), `-request.mjs` (тело задания, ограничиваемое контрактом из `/health`), `-core.mjs` (только диспетчер инструментов) | `test/shared-module-graph.test.ts`: каждый соседний импорт модуля встроен в `capabilities.rs`, иначе собранный сломается у пользователя |

Client limits come from the service through `/health`; nothing is duplicated as a
constant. A job always carries the model it was created with, and validation,
progress and metadata read that model's spec.

`strength` 0…1 mixes the finished edit back over the reference in latent space (`LatentBlend`
between the reference latent and the sampled latent). It is a measured choice, not a guess — the
engine was probed with 33 runs on one seed:

- cutting or rescaling the model's own sigma schedule collapses the picture (98–100 % of pixels
  resemble neither the source nor the edit): this model samples only on its exact 8 intervals;
- a constant noise mask (`SetLatentNoiseMask`) stays faithful at 1.0 and 0.8 and collapses below;
- starting from the reference latent (`KSampler` + `VAEEncode`, `denoise`) stays clean and is
  monotone in preserved pixels, but its instruction is all-or-nothing: nothing is edited up to
  0.85, from 0.9 the whole frame is repainted. That is a preservation knob, not a strength dial;
- latent mixing is the usable dial: at strength 0.2 the frame stays 218/1556 (RMS across the full
  colour range) from the source with its dark detail intact, at 0.8 it is 146 from the full edit.
  Middle values are a real half-tone where both versions show through — documented, not hidden.

`strength: 1`, or no `strength` at all, builds exactly the graph it built before this knob existed:
the mix nodes appear only when a smaller value is asked for, so no finished picture changed.

The same measurements corrected two claims that had been wrong. An edit is sampled **square**: its
side comes from the larger requested side (a 500×333 reference drawn at 512×512 returns 512×512),
and the model regenerates the whole picture with the reference as conditioning, so it cannot apply
an instruction to part of the frame only. Intermediate preview frames show the sampler's own
trajectory and ignore `strength`.

Hub tests must be discovered from their own directory — several files import
siblings by module name:

```
cd services/hub/tests && python3 -m unittest discover -s . -p "test_*.py"
```

## Shared MCP `enki-images / «Генерация изображений»`

- `image_inputs`: list this session’s attached originals and the last generated result, plus Vision capability and remaining attempts;
- `generate_image`: start drawing (`prompt`, optional size/seed);
- `generate_icon_pack`: 1–8 subjects in one job with a shared style, palette and background;
- `edit_image`: real image-to-image from `attachment:N` or `latest`; `strength` 0…1 mixes the finished edit back over the reference (0 ≈ the reference, 1 = the full edit, middle values a half-tone), omitted for normal instruction edits;
- `image_status`: readiness or job progress, bounded 20 s wait, stops on a terminal state;
- `get_images`: retrieve finished PNGs, save them in `.enki/generated-images/<job>/`, show cards, and report the job’s inference metadata;
- `cancel_image`: cancel without deleting already finished files.

The model should call these tools for raster-generation requests, retrieve and show the actual output, and visually inspect it when capable. A returned text description is not an image. Non-Vision models get file references without image-input blocks; Vision gets actual PNG blocks when requested. Never claim visual review without seeing those pixels.

## What the chat shows

While a job runs, the turn shows one **progress card per job** — phase from the engine
(`В очереди → Готовлю задание → Загружаю исходник → Рисую 2 из 4`), an accessible percent
bar and **Отменить**. The card is driven by a native proxy (`image_job`,
`image_job_cancel`, `image_job_result`): the WebView never receives the service key, and
polling stops as soon as the job reaches a terminal state. Errors show the service’s own
message, never a fake success.

If a turn ends before the agent retrieved the pictures (Stop, a long edit, a closed
window), the card saves the finished PNGs into `<chat>/.enki/generated-images/<job>/`
itself and shows them, so work already paid for on the GPU is not lost. Once the turn’s
own result cards contain the same job, the progress card disappears instead of repeating
the image. Cancelled and failed jobs keep a one-line honest note.

## Editing and budget

Attach a PNG/JPEG/WebP and ask «Перерисуй это в стиле аниме». Enki privately stages the original bytes for the actual session/message; the agent calls `image_inputs` → `edit_image(source=attachment:1)` → `image_status` → `get_images`. A follow-up «Поменяй волосы на синие» uses `source=latest`, the last completed primary image of this session. A new attached original replaces the retained one; an edit always comes back square (its side comes from the larger requested side) and sends the actual pixels, never a path.

**At most two total generation jobs per human request** — initial plus one correction, across generate/pack/edit. This is enforced by a durable per-session journal under a native OS file lock, survives restarts and concurrent calls, and does not refill on timer wakes. A lost acknowledgement is recovered by matching the newest live job’s metadata, never by a replayed POST. A new human message grants a new two-attempt budget.

Results are saved without overwriting files in the agent workspace `.enki/generated-images/<job>/image-NN.png`; generated cards stay visible when «Ход работы» is folded and duplicate retrievals do not duplicate cards. PNG dimensions/bytes and generated-file paths are bounded. When an agent’s file is on another device, Enki fetches only the exact job image from its configured authenticated service (`/jobs/{id}/images/{name}`), never a tool-supplied URL.

No previews, ZIP bundles or material maps exist any more: the Hub returns one PNG per generated item and optional edit metadata. Whole-frame editing is what the model does; exact pixel preservation, masks and transparency are not promised.

## The graph matters more than the instruction

The previous model needed the vendor's `TextEncodeQwenImageEditPlus` graph with reference
latents; the current one conditions through `TextEncodeQwenImage21`, which puts the
reference into the text encoder as a VAE latent and returns the sampling latent for an
edit. When an edit "does nothing", check the graph and the CFG first: CFG 1 keeps the
reference loosely by design, `best` (CFG 8) is what the vendor ships for editing.

## The model always uses these tools

When a session really has the image tools attached, the runtime appends an
`<enki-image-tools-v1>` block to that turn's system prompt: draw only through
`generate_image` / `edit_image` / `generate_icon_pack`, poll with `image_status`, return files
with `get_images`, and never build images with a script, curl or by writing a file into
`.enki` — a shell substitute produces no chat card. When no image tool is attached, the
block is absent, so the model is not pushed to invent one; it has to say that a new chat
or session restart is required. The block is hidden from the visible transcript like the
other app-owned policy blocks.

## Просмотр в чате

Превью резервирует место по размеру изображения, а без метаданных использует
квадрат. Рядом с видимой областью Enki получает файлы по одному и уменьшает
превью до 320 пикселей по длинной стороне. За пределами видимой области
полноразмерный файл и элемент изображения не удерживаются. По нажатию
открывается просмотрщик с оригиналом, масштабом и перетаскиванием. Escape
закрывает просмотр и возвращает фокус на кнопку.

У каждого задания одна карточка состояния. Она ждёт ответ сервиса до начала
следующего опроса. При ошибке доступен повтор проверки или загрузки файлов.
После появления результата в ответе карточка перестаёт опрашивать сервис.

## Shared runtime self-repair

Shared tools (images, web search, project map, schedules) are part of the product, not a
manual setup step. Every session start calls a bounded repair: the runtime directory gets
the files this build embeds, `node.json` is restored when a profile lost it, and the pinned
MCP SDK is installed once per app run only when it is actually missing (offline file
refresh never runs npm). A successful repair makes the tools appear in every chat,
including projectless ones; a failed one is reported as `mcpUnavailable` with the reason
instead of failing the session. This is why an app update cannot leave the tools
half-installed: the next session start reconciles the files with the new build.

Native update required for settings commands and shared runtime. A UI-only activation cannot install the native reader, OS vault integration or shared tool files. Publication does not interrupt active agents; install through the normal idle native-update flow.

Upgrade to this schema is one-time: `image-generation.json` keeps `enabled`/`endpoint`, the retired `provider`/`model` fields are dropped, the previous file is saved as `image-generation.before-hub-v1.json` and a `image-hub-v1.json` marker is written.

## Inference service operations

ComfyUI is managed by `comfyui.service` on VM 5400. The Hub's private
`images.py` gateway calls this VM; the Enki client never connects to ComfyUI or
receives its address/key. Keep the service in systemd and check both its unit
state and `/system_stats` before declaring image generation ready. A manually
launched ComfyUI can occupy port 8188 while systemd repeatedly fails to start a
second copy; check `/queue` first and only move an idle instance into systemd.
Do not change the V100 model flags or the model's local uncommitted attention
workaround without a quality comparison. The deploy on 2026-11-28 was
reconciled to one systemd-owned process; its restart counter reset to zero and
the queue remained empty. Existing local model changes and backup were kept.
