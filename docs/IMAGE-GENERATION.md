# Images in Enki

Settings → **Генерация изображений**: enabled switch, base service URL, OS-vault API key and a read-only connection check (`GET /health`). There is one model and one workflow — nothing to select. Source defaults contain only the LAN endpoint, no secret. Local operator provisioning can place a private 0600 `image-api.bootstrap` beside `image-generation.json`; installed Enki imports it into its own OS vault on first use and removes the temporary file. Existing keys are preserved. This is not a release credential and must never enter Git/Hub packets.

## The service

`<endpoint>` is the Hub's authenticated image route: `https://192.168.31.223:8443/api/images`. CT201 `192.168.31.59` may proxy that route for older clients; it is not the inference host. The Hub CT206 `enki-hub` is the only gateway and calls ComfyUI on **VM 5400 `v100-inference`** (`192.168.31.96:8188`), a Tesla V100-SXM2-32GB. Text-to-image uses **Z-Image Turbo** (6B, Apache-2.0, GGUF Q6_K, 8 steps) by default; image editing uses **Qwen-Image-Edit 2511** (GGUF Q6_K, Lightning 4/8-step LoRA). Both live on the same ComfyUI 0.46 instance; the request field `model` selects one explicitly. All `/api/images` routes require `Authorization: Bearer <token>`:

- `GET /health` → `{status: ready|degraded, model:{id,title,steps,multiple,max_side,max_pixels,max_items,modes}, engine:{name,device,vram_total_mib,vram_free_mib}, queue:{pending,running}}`;
- `POST /jobs` → **201** job. Body: `prompt`, `width`, `height`, `seed`, `items[]` (≤8), `source_image.data_base64`, `strength` 0…1. Unknown fields are ignored;
- `GET /jobs/{id}` → job with `state`, `progress:{phase,step,steps,percent,eta_seconds?}`, `images[]` and `error` when failed;
- `GET /jobs?state=&limit=` — recent jobs;
- `DELETE /jobs/{id}` — cancel a queued or running job (the Hub interrupts ComfyUI);
- `GET /jobs/{id}/images/{name}` — PNG;
- `GET /jobs/{id}/metadata` — request and inference parameters.

Models (`models` in `/health`, `model` in the job body; a job remembers its model):

| id | modes | best for | steps | measured 1024² |
|---|---|---|---|---|
| `z-image-turbo` (default for text-to-image) | text-to-image | drawing something new: illustration, product and photo prompts | 8 (`fast`) / 12 (`balanced`) at CFG 1 | 12.3 s warm, 22.6 s cold including load |
| `qwen-image-edit-2511` (default for image-edit) | text-to-image, image-edit | changing an existing picture, scene text | 4 / 8 / 40 | see the preset table |
| `qwen-image-2.1-turbo` | text-to-image, image-edit | newest edit quality; 7.1B, Qwen3-VL-8B encoder | 8 (`fast`, CFG 1) / 8 (`balanced`, CFG 3) | 21.6 s warm, 28.7 s cold |

Qwen-Image 2.1 Turbo samples on the model's own sigma schedule (official ComfyUI template:
8 intervals from 1.0 to 0, euler), so "balanced" raises CFG instead of the step count. Editing with CFG 1 keeps
the reference loosely (mean absolute difference ~0.27 correlation); the vendor recipe for edits is CFG 8, and the
`balanced` preset sits in between at CFG 3. The whole 2.1 stack is 14.2 GB unet + 9.35 GB encoder, measured
21.9 GiB of VRAM in use.

Switching models in the settings warms the chosen one up: `POST /model` queues a one-step warm-up job, so a
switch shows real phase and step progress instead of a spinner. A switch costs 13 s (small model) to ~30 s
(2.1) and is paid once; the chosen model is saved in the settings and sent with each request unless the tool
argument names another one.

`z-image-turbo` cannot edit: `submit()` refuses `source_image` with `model_does_not_edit` instead of silently
ignoring the reference. Both models run in fp16 on this V100 (`--fp16-unet`); Z-Image declares bf16/fp32 support
upstream, so a black or NaN frame is a real failure mode to watch, not an imaginary one. `docs` keeps the
measured numbers below instead of promises.

Sampling presets (`quality` in the job body, `qualities` in `/health`):

| preset | graph | time (1024², V100) |
|---|---|---|
| `fast` (default) | 4-step Lightning LoRA, CFG 1 | ~30 s |
| `balanced` | 8-step Lightning LoRA, CFG 1 | ~60 s |
| `best` | base model, 40 steps, CFG 4, aura-flow shift 3.1 | ~20 min |

Measured on 2026-11-29 through the Hub gateway (Qwen-Image-Edit 2511 Q6_K, `--fp16-unet`):

| run | wall time | notes |
|---|---|---|
| 512² `fast`, warm engine | 13.7–14.2 s | ~0.7 s/step after the first |
| 768² `fast`, cold | 39.8 s | ≈25 s of that is model/engine preparation |
| 768² `balanced` (8 steps) | 55.4 s | ≈4.3 s per step, peak VRAM 24.6 GiB of 32.8 |
| Z-Image 512² 8 steps | 5.1 s | warm engine |
| Z-Image 1024² 8 steps | 12.3 s | warm engine, 17.4 s at 12 steps |
| edit 1024² 4 steps (Qwen) | 83.0 s | cold: the model switches back and reloads |
| Qwen-Image 2.1 Turbo 1024² t2i | 21.6 s | warm, CFG 1; 29.7 s at CFG 3 |
| Qwen-Image 2.1 Turbo edit 1024² | 44.5 s | includes switching back to the model |
| model switch (warm-up job) | 13.4 s | Z-Image after 2.1; ~30 s the other way |
| runtime check | `torch 2.14.1+cu130` | `arch_list` has **no sm_70**: this VM runs the `volta-forever` shim (device reports capability 7,5). FP16 matmul is finite but partly emulated, so timings are not native-Volta numbers. |

An out-of-memory failure is retried exactly once: the Hub asks ComfyUI `POST /free`
(unload models, free VRAM) and reruns the same prompt; a second OOM fails the job with
the engine message, and non-memory errors are never retried.

`fast` is enough for ordinary edits; a change that has to win over a strong reference
(hair colour, swapping a small object, precise text) needs `best`. Ask the owner before a
`best` job: it occupies the only GPU for many minutes. `variants` (1–4) renders the same
prompt one seed apart for a choice.

States: `queued → running → completed | failed | cancelled`. Progress is real: step counters arrive from ComfyUI over its WebSocket, so `sampling 1/4 … 4/4` and percent are actual sampling, not a timer. `eta_seconds` appears from the second step on: the Hub divides the measured interval between the last two step events by the remaining steps. It is absent before the first interval (a single point measures nothing) and is never derived from a wall clock in the UI. Limits: sides 256–1536, multiples of 16, `width×height ≤ 1048576`, prompt ≤ 2000 characters, source ≤ 8 MiB.

## Shared MCP `enki-images / «Генерация изображений»`

- `image_inputs`: list this session’s attached originals and the last generated result, plus Vision capability and remaining attempts;
- `generate_image`: start drawing (`prompt`, optional size/seed);
- `generate_icon_pack`: 1–8 subjects in one job with a shared style, palette and background;
- `edit_image`: real image-to-image from `attachment:N` or `latest`; `strength` 0…1 is an optional edit-intensity control, omitted for normal instruction edits;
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

Attach a PNG/JPEG/WebP and ask «Перерисуй это в стиле аниме». Enki privately stages the original bytes for the actual session/message; the agent calls `image_inputs` → `edit_image(source=attachment:1)` → `image_status` → `get_images`. A follow-up «Поменяй волосы на синие» uses `source=latest`, the last completed primary image of this session. A new attached original replaces the retained one; edits keep the source aspect unless a size is given and send the actual pixels, never a path.

**At most two total generation jobs per human request** — initial plus one correction, across generate/pack/edit. This is enforced by a durable per-session journal under a native OS file lock, survives restarts and concurrent calls, and does not refill on timer wakes. A lost acknowledgement is recovered by matching the newest live job’s metadata, never by a replayed POST. A new human message grants a new two-attempt budget.

Results are saved without overwriting files in the agent workspace `.enki/generated-images/<job>/image-NN.png`; generated cards stay visible when «Ход работы» is folded and duplicate retrievals do not duplicate cards. PNG dimensions/bytes and generated-file paths are bounded. When an agent’s file is on another device, Enki fetches only the exact job image from its configured authenticated service (`/jobs/{id}/images/{name}`), never a tool-supplied URL.

No previews, ZIP bundles or material maps exist any more: the Hub returns one PNG per generated item and optional edit metadata. Whole-frame editing is what the model does; exact pixel preservation, masks and transparency are not promised.

## The edit graph matters more than the instruction

The vendor's 2511 workflow conditions the edit through
`TextEncodeQwenImageEditPlus` with the source as `image1`, wraps both conditionings in
`FluxKontextMultiReferenceLatentMethod` (`index_timestep_zero`) and samples the model
through `ModelSamplingAuraFlow` with shift 3.1. The older
`TextEncodeQwenImageEdit` node accepted the same-looking inputs but produced an edit that
reproduced the source pixel-for-pixel: hair colour, background and object swaps were all
ignored, even at 40 steps and CFG 4. After switching to the Plus encoder plus reference
latents, the same four-step job turns dark hair neon green and platinum blonde while
keeping face, implants, lighting and background. When an edit "does nothing", check the
graph, not the prompt.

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
