# Managed model services

Since 2.0 the only executing agent is the bundled **Enki Runtime** (pinned Pi
SDK). It — not the window — discovers Hub routes, holds whole-turn Hub leases and
decides when a model may be called. Older 0.2.x clients (OpenCode or Pi CLI) are
still served by the same Hub through their own provider blocks.

## Сохранённая модель и обновление каталога

Проверка доступности — наблюдение, а не идентичность выбранной модели. Если
обновление каталога временно не подтвердило провайдера, текущая модель чата
остаётся отдельной строкой «Текущая модель» с пометкой «выбор чата сохранён».
Другие неподтверждённые модели по-прежнему скрыты. Runtime проверяет доступ при
реальной отправке; UI не выдаёт отсутствие проверки за отказ и не подменяет
сохранённый выбор провайдером по умолчанию.

## Квоты Kimi Code

Kimi For Coding публикует официальную квоту подписки на
`GET https://api.kimi.com/coding/v1/usages`. Запрос авторизуется тем же
OAuth access token Kimi Code, который уже хранится для модели; логин и пароль
кабинета не нужны и не сохраняются. Enki показывает 5-часовое окно, недельное
(если опубликовано), месячный общий расход, расход по коду, даты сброса и
дополнительную квоту. Ответ строго валидируется: отсутствующее окно не
превращается в выдуманный процент. Для провайдеров без официального API Enki
показывает только собственный расход по истории и прямо это указывает.

## Баланс DeepSeek

DeepSeek публикует официальный денежный баланс на
`GET https://api.deepseek.com/user/balance` (CNY/USD, подарено/пополнено,
доступность API). Enki использует сохранённый ключ провайдера и показывает
баланс с автообновлением раз в минуту. DeepSeek API не публикует остаток или
расход токенов, поэтому Enki отдельно показывает точный расход токенов по своей
истории и не пересчитывает деньги в выдуманные токены.

## Hub coordinator

The normal path for the owner's shared models is:

```text
Enki (Windows / macOS / Linux)
  → Enki Runtime → native broker → authenticated, pinned HTTPS → Hub catalog + reservations + status
      → private control API → gateway in VM 5100 → one resident V100 model
      → truthy loaded health + exact model ID → fixed Strata gateway in VM 5200
Enki Runtime → the model's inference URL (Pi provider entry) → streaming model response
```

Hub coordinates models; it does not proxy token streams, run agents, execute
commands, move GPUs or implicitly boot VMs. A VM's gateway alone owns unloading,
loading and health checks of its child engine. Separate physical GPUs have separate
resource IDs and do not block one another. Two services for one physical GPU must
share one resource ID. The Pi provider entries of the shared catalog are what 2.0
applies; OpenCode blocks remain only for 0.2.x clients.

The shared model catalog has an optional explicit field:

```json
"control": {
  "service": "v100",
  "bindings": { "artemis31-v100": "artemis31-v100" }
}
```

It accompanies the provider definitions, so adding a provider cannot silently
omit its readiness gate again. Clients receive service IDs and model bindings,
never gateway credentials. Routing discovery is independent of whether the device
has opted into writing Hub providers to its engine config. A known Hub-managed
model fails closed when Hub is unavailable or removes its binding. Remote clients
use the same Hub identity and need no model-control SSH tunnel or control key.
Their inference transport remains configured in their owning agent.

Only the Hub operator configures `/etc/enki-hub/model-services.json`, a private
0600 file readable by the Hub service user. Example:

```json
{"services":{"v100":{
  "label":"Tesla V100 · VM 5100",
  "resource":"tesla-v100",
  "endpoint":"http://192.168.31.93:8080",
  "tokenFile":"/etc/enki-hub/model-services-v100.key"
}}}
```

The key file must also be a private regular 0600 file. The existing systemd sandbox
keeps `/etc` read-only for the service. `ARVELA_MODEL_SERVICES_CONFIG` can override
the operator path. No HTTP endpoint accepts a gateway URL, shell command or key.
A fixed service additionally sets `kind: "fixed"`, its exact `model` and `agents`;
it is checked via `/health` and `/v1/models` without inference or implicit startup.

All coordinator routes require the usual device authentication:

| Route | Request / result |
|---|---|
| `GET /api/model-services/catalog` | Public explicit routes for registered clients |
| `POST /api/model-services/inspect` | `{providerID,modelID,agent}`; read-only status |
| `POST /api/model-services/prepare` | Same IDs + opaque `requestKey`, `mode: select/run`; status with a ticket in `operation_id` |
| `POST /api/model-services/status` | `{ticket}`; observe progress and renew the reservation |
| `POST /api/model-services/release` | `{ticket}`; release this device's reservation, without stopping the model |

Prepare is idempotent for a device and request key. The runtime retries a lost
acknowledgement or a transient failure (network, timeout, 408/429/5xx) **once
with the same key**, refreshes the key once only after an explicit
`lease_expired`, and answers a generic 409 or other 4xx without retrying; at most
three prepares per readiness check. FIFO reservations are persisted in
`model-reservations.sqlite3`, scoped to the authenticated device. Same-model
clients can share residency. Another model waits while an earlier request or an
active run owns that GPU, including gaps when the agent is running tools rather
than generating tokens. A run reservation is taken by the runtime right before
the exact model is used: the source model before it summarises history for a
smaller target, the target before its turn, the current model before a manual
compaction. Manual, queued and scheduled prompts use the same path.

While waiting/loading, status is polled about every 800 ms. While a turn,
summary or compaction holds a lease, the runtime renews it every 15 seconds;
settled sessions release on the next renewal tick. If the Hub **explicitly**
ends or replaces a held reservation, the runtime stops the work that depends on
it — a running turn, a source summary, a manual compaction or a target about to
be selected — with a truthful `HubLeaseLost` notice and a cancelled outcome; it
never re-prepares mid-turn or continues on whatever model the Hub now serves. An
unreachable Hub or an unreadable answer does not count as loss. Abandoned
reservations expire after 10 minutes without contact; Hub restart retains
reservations without restarting prompts. Loader failure or an out-of-Hub model
change is terminal, with no automatic inference replay. Coordination does not
grant additional tool permissions.

Progress is scoped to the requesting chat. Checking, waiting, unloading, loading
and warming show concise Russian status; byte progress is shown only if the
loader reports it. No invented overall percentage. Ready status disappears.
Stop/cancel keeps the draft and prevents dispatch; cancelling selection retains
the previous model. A prompt is sent only after the exact requested model is ready.
A readiness **check** of a Hub-owned model (Settings or a failed message) only
inspects status: it never prepares, selects or calls the model.

Some service profiles (e.g. Strata) execute one request at a time with a FIFO
queue inside the engine. Same-model clients share the Hub residency, so a
second chat of the same device waits in that engine queue without any Hub
message. The runtime proves this locally: while an earlier inference request
for the same service target is still active, the waiting chat keeps showing
«Модель отвечает другому чату» instead of a silent wait, and the claim clears
when the slot frees or the answer starts. Traffic from other devices is
invisible to this device, so those waits keep the generic server status text.

Legacy explicitly configured local services remain supported for other deployments.
Additional providers at an already bound API root inherit its control gate and
require fresh registry authorization for their exact ID; names/prefixes do not
establish ownership. Hub routes take precedence over these local bindings.

Enki separates the **agent** (always the Enki Runtime in 2.0), its provider/model
selection, and the **inference service** holding weights in VRAM. Read-only
archives of former OpenCode/Pi CLI chats keep their provenance; continuing one
creates a new Enki chat.

Enki keeps provider credentials in the OS vault, so the pinned SDK ignores the
agent directory `auth.json` while the runtime uses that vault. A credential the
SDK or its CLI wrote there — for example a subscription OAuth token obtained
outside Enki — is therefore adopted once at runtime start: only for providers
Enki already knows, only when the vault holds nothing for them, and the vault
value always wins. The file itself is never changed, and a broken or absent file
never blocks startup. This is what makes such a subscription's models selectable
without copying keys by hand.

For a subscription provider the owner also sees the provider's own quota, not
only Enki's local counter: Kimi Code publishes it at `<api base>/v1/usages`
(`usages.limit5h`, `limit7d`, `monthCode`, `monthTotal` with `usedRatio` and
`resetAt`, plus `extraUsage`). `GET /providers/usage` resolves the stored
credential (a refreshed OAuth token, never a stale `auth.json` copy), reads that
endpoint and returns only the documented fields. The context meter shows the real
5-hour and monthly percentages with their reset times; when the provider answers
nothing, the honest local counter remains. Providers that publish no quota are
not asked.

The same applies to credentials the owner centralises on Hub. The private
operator file `model-services.json` may carry a `credentials` map, e.g.
`{"deepseek":{"type":"api_key","key":"…"},"kimi-coding":{"type":"oauth","access":"…","refresh":"…","expires":1794167880214}}`.
These values live only in that private 0600 file, never in the public catalog.
`POST /api/model-services/credentials` with `{providerID}` returns one of them
to an authenticated device. At start the vault-backed runtime adopts them for
known providers that have no stored credential yet, so every device of the owner
can select the same models (DeepSeek, Kimi, etc.) without copying keys by hand.

## Основной режим Hub и прямой резерв

In `Настройки → Модели (Hub)` the default is **Hub primary**. On every
connection Enki reads the shared catalog, merges its Pi providers into the
runtime `models.json`, then asks the runtime to adopt the provider credentials
that Hub serves into the OS vault. A new device therefore needs only the Hub
connection: common local and external model definitions and their keys are
available without typing them per device. Local models remain Hub-controlled:
their route and whole-turn reservation are required even in the fallback mode.

**Обновить список** in the model picker (and **Обновить модели** in the Hub
catalog settings) re-fetches and applies the shared catalog in primary mode before
re-reading providers. This repairs a device that first connected while the Hub
catalog was temporarily empty.

Turning the switch off selects the **direct fallback**. The shared catalog is
not applied automatically; external models use the providers and credentials
already saved on this device, and local models still require Hub. This is for a
Hub outage, not a second independent model catalog. The Hub still coordinates
local gateways and does not proxy token streams: inference goes to the model's
own endpoint. External provider credentials on Hub are copied into the device's
system vault only for fallback and normal SDK authentication; they are never
written into the public catalog.

## Configuring a service

In Settings → Services of models, add a name, the exact provider ID, a loopback
HTTP origin and mappings, one per line: `model-in-agent=model-in-service`.
For another provider pointing at the same engine, add another binding with the
same origin. Those bindings share one switch operation, progress and credential.
The API must use the version-1 contract below. An unmanaged model keeps its
existing behavior; managed models require a verified catalog before sending.

Connect remote services through an authenticated SSH tunnel; the WebView cannot
connect to arbitrary LAN origins. Never put a token in the URL or mapping. Enter
the control key and select “Connect and check”. Keys use the system credential
store and are restored after relaunch; credentials never enter preferences.
Removing a binding does not
stop the external service or erase an agent's provider configuration.

Provider URLs and models are configured in the runtime's model catalogue (the
Pi entry of the Hub catalogue or Enki's own `models.json`). For a Pi-only service
model, configure the provider header `X-Ninfer-Agent: pi`. The NInfer gateway
conservatively treats missing headers as `opencode` (a 0.2.x client). This is an
explicit client compatibility policy, not cryptographic proof of agent identity;
protect inference endpoints with the existing private network/tunnel controls.
The catalog's `agents` list determines visibility. No model-name matching is used.

## Discovery, offline models and selection

Configured models remain in the picker when their inference service is offline.
The picker shows the runtime's connected/configured providers, custom IDs and
access badges. Service bindings supplement providers configured in the runtime
catalogue. Removing a model from the catalogue or its binding removes that source
of the row; removing a service alone does not erase an independent provider
configuration. On a fresh runtime, a model whose Hub ownership is still unknown
waits for the Hub catalogue: it is never sent directly just because the route
cache is empty, and an unreadable catalogue refuses instead of guessing.

The service catalog stores only last-known public display metadata in preferences,
scoped to its endpoint. This retains labels and Pi-only visibility across relaunch
and temporary network failures. Cached metadata never authorizes inference; an
unknown policy must be obtained from the service before execution. Fresh policy
changes replace the display metadata. Keys remain in the system credential vault.

“Обновить список” in the picker reads the runtime and service catalogs without
loading weights or prompting a model. Partial failures retain configured rows and
show the error. Selecting a managed target in an idle chat is one runtime model
transition (summary with the current model first when the history does not fit).
Failure opens a modal
with retry, leaves the row and the previous selection intact, and never selects a
substitute. A late readiness result cannot change another chat or workspace.
Previously selected configured models also remain selected when offline.

## Model connection failures

An assistant model transport error is displayed once, separately from the
runtime event-stream connection. “Проверить модель” on a managed model's
failed message reads a fresh catalog and status for that message's exact model.
It never calls select, changes weights or sends a prompt. A reachable service
with a different active model, a loading operation or failed engine is not
reported ready. Configuration changes invalidate in-flight checks; their result
does not appear in another chat. HTTP authentication/balance errors retain their
own meaning rather than being classified as a tunnel outage.

After a transport failure, completed tools are retained. Continue the agent or
its paused queue explicitly after verifying readiness; do not replay an entire
turn automatically, because commands may already have changed files or websites.

When the configured model API is on loopback and its fetch fails at the connection
level before an HTTP response, Runtime waits for TCP readiness for about 90 seconds
and permits one retry in that fetch wrapper. This includes Responses as well as
Completions. Stop cancels the wait; HTTP errors, an interrupted response stream and
non-loopback hosts do not trigger this mechanism. TCP readiness is not proof that
the model is ready, or that a failed fetch never reached the upstream gateway.
The wrapper does not replay completed tools, switch models or replace Hub readiness.

For an external inference tunnel, use the service VM's SSH host directly when
reachable, avoiding an unnecessary dependency on the hypervisor's SSH server.
On macOS a LaunchAgent can supervise `ssh -N` with:

```text
BatchMode=yes
ExitOnForwardFailure=yes
ConnectTimeout=10
ConnectionAttempts=1
ServerAliveInterval=10
ServerAliveCountMax=3
TCPKeepAlive=yes
StrictHostKeyChecking=yes
ControlMaster=no
ControlPath=none
ForkAfterAuthentication=no
PermitLocalCommand=no
```

Bind every local forward explicitly to `127.0.0.1`; retain the service's actual
remote bind address. Set `RunAtLoad=true`, `KeepAlive=true` and
`ThrottleInterval=10` in the LaunchAgent, with private stdout/stderr log files.
This bounds failed connection attempts, detects an unresponsive SSH peer and
restarts exited SSH processes, including successful exits. It cannot guarantee
service availability during network loss or prevent interruption of a request
already streaming when the network fails. After recovery verify `/v1/models`
and the authenticated control status, not merely that the local port listens.
Do not disable host-key verification, expose a LAN listener or restart the
inference server as a recovery shortcut. (Tunnels matter mostly for 0.2.x
clients and direct services; Hub-routed 2.0 models use the LAN routes of the
catalogue.)

For a listening but stalled forward, `scripts/model-tunnel-supervisor.py` also
checks the actual HTTP endpoint every 15 seconds with a 5-second timeout. Three
consecutive transport failures stop only the SSH child it owns and reconnect
with 10–60-second backoff. Any HTTP response, including 401/503, proves transport
and does not cause an SSH restart. It ignores environment proxies and does not
follow redirects. It never makes inference requests or retries user work.

Run this optional macOS helper from a private stable local directory using a
LaunchAgent and an installed Python 3 interpreter. Pass a private JSON file:

```json
{
  "ssh_host": "service-vm",
  "forwards": [{"local_port": 18021, "remote_host": "10.0.0.5", "remote_port": 8080}],
  "health_port": 18021,
  "health_path": "/health"
}
```

The alias uses existing SSH keys/known hosts. Health must be a cheap endpoint on
the same gateway, independent of model generation. Keep this file and logs
private; no credentials belong in it. A timeout can interrupt a streaming request
if a gateway also stalls its health endpoint, so that endpoint must remain
responsive under load. The helper supervises only its child, never searches for
or terminates external SSH/agent/model processes. Offline unit/HTTP tests are in
`scripts/test-model-tunnel-supervisor.py`; live qualification here is macOS only.

## Общие V100-профили

С 2026-10-15 Qwen, Qwen Pi и Gemma 4 31B используют один gateway и одну
VM 5100. NInfer и llama.cpp запускаются последовательно через явные профили
реестра; смена движка не требует передачи GPU между VM. Gemma доступна под
провайдером `local-gemma4` (Enki 2.0 и клиентам 0.2.x); профиль Qwen Pi
сохраняет свою политику.
Подробности и фактические проверки: [локальные модели](LOCAL-MODELS.md).

## Version-1 control contract

All control requests require `Authorization: Bearer <control-key>`.

| Route | Behavior |
|---|---|
| `GET /v1/model-control/catalog` | `{schema:1,models:[{id,label,agents,context_window}]}` |
| `POST /v1/model-control/select` | `{model,agent}`; returns status, 202 while switching, 200 when ready |
| `GET /v1/model-control/status` | Current operation and real loader events |

Status includes `operation_id`, `phase`, `ready`, `active_model`, `target_model`,
`elapsed_seconds`, `active_requests`, `error`, and optional `loader` with
`phase`, `current`, `total`, `unit` (`bytes` or null). Phases are `unloaded`,
`draining`, `unloading`, `loading`, `warming`, `ready`, `failed`. Bytes measure the
current loader stage, not an invented overall completion percentage. Ready means
the native engine passed health and confirmed the requested public model ID.

The runtime waits for the exact model before normal, queued, scheduled or
compaction requests. It keeps the draft on failure. A changed configuration,
conflicting operation or changed workspace cancels dependent sending. Changing
a model during the current chat's running turn is deferred to its next prompt.
Remote clients and other chats still need coordination: gateway draining covers
active HTTP requests, including streams and native queued requests, not an entire
agent tool loop. It never chooses a substitute model after a failure.

## One runtime, common surfaces (2.0)

Streaming text, reasoning, tools, Stop, usage, model/effort selection, history,
edit as a branch, compaction, images, prepared attachments, questions, file and
shell approvals, LSP, extensions and their UI, the terminal, files and Git, the
per-chat changes panel and remote SSH execution are all provided by the same
Enki Runtime — on this computer or on the selected SSH host. There is no
per-engine matrix: all writable chats use the same core. Archive import and
continuation follow [DATA-RECOVERY](DATA-RECOVERY.md).

Control keys use the OS credential store (macOS Keychain, Windows Credential
Manager, Linux Secret Service), separate from preferences and provider API keys.
The stable vault namespace survives the product rename. A locked/unavailable store
is a visible error, with no plaintext-file fallback. «Забыть ключ» removes the
shared endpoint credential; all bindings lose authenticated discovery.
Browser-only development keeps credentials in memory. Linux requires an unlocked
Secret Service session; Windows/Linux vault acceptance has not been run on Mac.

## Стабильность контекста локальных моделей

- Runtime оставляет постоянные правила и ориентацию по текущему проекту в системном промпте. Названия других чатов туда не передаются. До пяти текущих локальных уроков проекта фиксируются на пользовательский ход и добавляются через SDK к последнему пользовательскому сообщению только в копии для модели. Они не дописываются в историю и не попадают в запрос автосжатия как отдельный блок. Следующий ход получает актуальный снимок; повторное использование прежнего хвоста при этом не гарантируется.
- Для локальных OpenAI Chat Completions Runtime упорядочивает объявления инструментов по имени и ключи схем в JSON запроса независимо от протокола прогресса. Это не пересоздаёт каталог и не меняет разрешения или состав. Дубликаты/неизвестная форма не переупорядочиваются. Смена реальной схемы, состава, модели или сжатие старой истории всё равно могут сбросить повторное использование префикса. Уже настроенное обнаружение браузера до первого запроса сохраняется.
- Для длинного вывода `bash`/`powershell` локальным моделям Runtime сохраняет начало и конец и извлекает целиком распознаваемые строки ошибок из середины (например, имя упавшего теста, имя символа компилятора и код завершения). Если SDK даёт путь полного лога и диагноз распознаётся, окна короче. Если диагностические строки не помещаются, Runtime не сокращает результат дополнительно. Это не восстановление текста, который сам SDK уже отсёк, и не универсальный разбор всех форматов.
- Размер JSON каталога — не число токенов и не доля лишних инструментов. Для сравнения политик дополнительно нужны последовательные парные рабочие трассы: доля вызванных инструментов, промахи обнаружения, `cached`/`processed`, время до первого полезного действия и до проверенного результата. Автоматическое скрытие инструментов не включено.

## Два общих ресурса и ручной возврат (2.0.342)

Hub — координатор для Desktop и Remote. Выбор модели хранится в чате;
фактическую загрузку сообщает шлюз конкретной VM. `inspect` не загружает
модель. Клиенты опрашивают состояние независимо, различают занятость,
переключение и готовность. `activity` содержит только счётчики активных,
чужих и ожидающих броней и флаг генерации. Никакие тексты не передаются.

- `rtx5090`: Glimmer и Flash Next. Для открытого чата при несовпадении
  доступен явный возврат, переход на уже загруженную модель или выбор другой.
- `v100-images`: Qwen4 35B A3B и ComfyUI. Каталог v20 добавляет
  `local-qwen4/qwen4-35b-a3b`, `off/low/high/xhigh`, 393216/64K. Только явный
  `select` разрешает возврат из режима изображений (`manualLoad: true`).
  Выбор другой модели или просмотр чата не запускает Qwen4. Обычный `run`,
  очередь и таймер не могут её пробудить. На этом ресурсе смена выполняется
  существующим `gpu-switch` внутри VM, не командами с устройства.
  `services/v100/ownership.py` — исходник локального manager.py. Когда API Lapilli отклонил соединение и systemd подтверждает inactive/failed, при открытом шлюзе изображений активен ComfyUI. Наблюдение не запускает LLM. Явное переключение на Qwen4 закрывает шлюз, дожидается простоя и выгрузки, проверяет свободную память и только затем запускает остановленную службу. Запуск требует разрешения оператора на фиксированную команду `systemctl start lapilli.service`. При отказе открывать изображения можно лишь после подтверждения остановки и освобождения VRAM.

Рабочий поток Hub ждёт свободную V100 (до 300 с), подтверждает `comfyui`
и удерживает блокировку ресурса на время всей генерации, включая варианты.
Обратного select нет даже при ошибке. Уведомление о завершении в Code Mode
может прийти позже через карточку задания. Для вызова Code Mode из самой
Qwen4 Runtime уступает бронь этой сессии перед инструментом и повторно
запрашивает её перед следующей генерацией текста. Если GPU отдана ComfyUI,
продолжение Qwen4 невозможно до ручного выбора; результат инструмента остаётся
в чате. Для непрерывного анализа изображения используйте модель на другой GPU.

VM: `services/v100/enki_switch.py`, `gateway.py`, `enki-v100.service`;
раздельные случайные ключи управления и инференса в `/etc/enki-v100`,
доступ к управлению только с Hub. Отдельная учётная запись без shell.
На Hub — приватная запись `v100-images` с одноимённым ресурсом, tokenFile,
manualLoad и отдельным provider credential. Не публиковать ключи в каталоге.
За пределы доверенной сети шлюз не выводить. Для отката сначала дождаться
простоя обеих очередей, убрать запись модели через CAS, затем восстановить
сохранённые файлы Hub и приватный реестр, остановить только адаптер Enki.

## RTX5090: Strata — 2026-10-19

Сохранены service/resource `rtx5090`, served ID и прежние URL (запись Pi для
Enki 2.0, запись OpenCode для клиентов 0.2.x).
НаVM5200 работает независимый Strata и inference-only gateway; полный
сервер доступен только через loopback с отдельным закрытым ключом.
Каталог Hub обновляет название и исправляет Pi contextWindow до262144;
провайдеры, ключи клиентов и V100-привязки сохранены. Отдельной версии
Desktop для смены этого серверного движка не требуется.

Fixed-проверка теперь читает JSON health: HTTP200 не открывает gate при
loaded=false, status=loading/error, maintenance!=serving или чужом model.
Рекламируемое наличие модели в `/v1/models` само по себе не доказывает готовность.
Ни inspect, ни watchdog не запускают inference и не повторяют промпт.
См. [инструкцию Strata](../services/strata/README.md).

## RTX5090: одна локальная модель — Qwen (с 2026-12-01)

Ornith 1.5-122B выведен из эксплуатации по решению владельца: из локального
осталась `qwen38-flash-next`, остальное — облачные модели. Линия была короткой и
закрыта осознанно: 14 ноября Ornith прошёл llama.cpp → PolyStrata → Infernix
NVFP4 (артефакт 75,3 ГБ, контекст 262 144, decode 45,5 tok/s при 65K, тёплый
цикл переключения 50–58 с). Замеры, pinned-коммитыengine и описание сервиса —
в Git: `38d6ed6`, `891d19f`, `63a701a` (`services/infernix`, `services/ornith`
удалены вместе с сервисом).

Что осталось на VM 5200 (`192.168.31.71`):

| Сервис | Адрес | Роль |
| --- | --- | --- |
| `strata-api.service` | 127.0.0.1:1920 | Strata Qwen Flash Next NVFP4 |
| `model-gateway.service` | 192.168.31.71:1921 | единый аутентифицированный вход для клиентов |
| `nginx` | 1919 | прежний URL inference для старых клиентов |

`/srv/models` занимает только `qwen38-flash-next-strata` (121 ГБ). Юнитов
`ornith-*` / `infernix` в VM нет, а каталог Hub отдаёт `local-qwen`, `deepseek`
и `kimi-coding` — вторая локальная модель не предлагается ни агенту, ни клиенту.
Контракт gateway (раздел выше) не менялся: он по-прежнему сверяет сохранённый
выбор с `ActiveState` и health сервисов, а не только с `active.json`, и ждёт
прогрева вместо ложного `ready`.

Автозапуск после потери питания остался: VM 5200 `onboot=1`,
`startup order=21, up=180, down=180` — проверялось двумя контролируемыми
перезагрузками 2026-11-15, после второй Qwen поднялась сама и ответила через
gateway. Полный цикл переключения между двумя моделями больше не проверяется:
второй модели нет.
