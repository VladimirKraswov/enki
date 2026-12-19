# Context, access, queue and dictation

## Недавние сбои (2.0.301)

С 2.0.301 проверка путей чтения remote/session и remote/command допускает UUID устройств, сессий и команд, в том числе начинающиеся с цифры. Отказ до сети — `hub.local_path`; таймаут, сеть, сертификат, прерванный ответ и классы статусов — `hub.timeout`, `hub.network`, `hub.tls`, `hub.interrupted`, `hub.http4xx`, `hub.http5xx`. Остальное — `hub.failure`. Дубли итогов одной команды из двух потоков исключаются в памяти окна (последние 256 пар чат/команда; идентификаторы в журнал не попадают).

В каталоге данных текущего профиля, рядом с `workshop`, находится `incidents.sqlite` (создаётся при первом событии). В Мастерской для разбора последних суток: `sqlite3 -readonly ../incidents.sqlite "SELECT datetime(minute*60,'unixepoch','localtime'),code,count FROM incidents WHERE minute>=unixepoch()/60-1440 ORDER BY minute DESC LIMIT 80"`. Время округлено до минуты. На записи удаляются корзины старше 7 суток, максимум 4096 пар минута/код, 512 страниц SQLite (2 МиБ при 4 КиБ). При потоке сбоев окно короче. Пакеты интерфейса каждые две секунды только при событиях. Это best effort: при аварии, блокировке базы или сбое диска возможны пропуски. Числа — сигналы, не уникальные задачи.

`runtime.start` — отказ старта ядра; `ui.error/rejection` — необработанные ошибки; `hub.failure`, `stream.failure` — запросы Hub и поток событий; `task.failure/verification`, `tool.failure`, `model.retry` — наблюдаемые ошибки задач, проверок, инструментов и повторы. `voice.capture/asr/empty/queue/seam` — захват, запрос, пустой ответ на активный звук, остановка очереди, уточнение. Только фиксированные коды и счётчики; журнал не содержит записи голоса и не отправляется на Hub. Это наблюдения клиента, не журналы удалённых машин. Старые механизмы Hub не меняются.

С 2.0.304 пустой ответ штатного GigaAM v4 с нулём декодированных блоков и удалённой VAD полной длительностью 0,25–17 секунд считается неречевым фрагментом даже при всплеске громкости. Цифровая тишина проверяется также при восстановлении звучавших фрагментов. При неоднозначном пустом ответе на активный звук очередь сохраняется. Доступно восстановление, а после остановки — пропуск с подтверждением удаления только одного нераспознанного фрагмента в начале очереди. Удаление совпадающих слов допускается только у соседних фрагментов одной записи при неизменённом хвосте черновика.

Fresh chat composers, including the first in a project, prefer the local `qwen38-flash-next` when listed, ahead of inherited defaults. An explicit choice for the current composer wins. Existing chat identities and model access checks remain unchanged.

The dictation input selector is device-local and does not open the microphone. While the floating-point Web Audio analyser is running, readiness requires three consecutive varying signal windows and a subsequent durable checkpoint. A muted track invalidates both. Silence during device startup is not a ready signal. Without analyser support the unmuted recorder checkpoint remains the fallback. Capture asks for mono input without automatic voice processing; devices may ignore ideal constraints.

Every chat runs in the bundled **Enki Runtime** with the [pinned Pi SDK](RUNTIME.md). Context, compaction, model transitions, the queue and timers are owned by
that runtime; the window only displays state and forwards explicit user intent.

## Ответы на вопросы агента

В свободном ответе доступны многострочный текст, тот же микрофон с восстановлением
диктовки, выбор файлов, перетаскивание и вставка скриншота. Большая текстовая
вставка и слишком длинный продиктованный ответ становятся текстовым вложением без
обрезки. Текст, выбранные варианты, файлы и запись привязаны
к конкретному вопросу и рабочему пространству; обычный черновик промпта сохраняется
отдельно. Ctrl/⌘+Enter отправляет ответ. Отправка блокируется на время записи и
подтверждения; повторный клик не создаёт второй запрос.

Возможности файлов берутся у модели, которая сейчас ждёт ответ, даже если для
следующего запроса уже выбрана другая модель. Файлы проходят обычную подготовку Enki: документы и аудио преобразуются для
модели, изображения передаются Vision-модели. На локальном компьютере оригиналы
поддерживаемых изображений также доступны инструментам редактирования; модель
без Vision получает явное объяснение, что она не видит пиксели. Ответ продолжает
ожидающий инструмент `question` в том же ходе работы, а не запускает новый промпт.
До подтверждения ядром сохраняются текст и файлы. Ошибка преобразования, связи
или устаревшее удалённое ядро оставляет их в черновике. В журнал событий попадают
метаданные файлов, исходные байты хранятся отдельно с проверкой SHA256. Текстовые
диалоги расширений также поддерживают диктовку; их строковый API не принимает
двоичные вложения.

## Context

Лупа в области переписки открывает поиск только по выбранному чату. Пустое поле показывает отправленные запросы с краткими локальными названиями и временем, ввод — совпавшие части видимых сообщений. Поиск дочитывает старые страницы, пока панель открыта. Выбор результата переносит фокус на реплику и открывает свёрнутый шаг, когда нужно. Лента подхватывает соседние сообщения при прокрутке к краю; «Вниз» возвращает к текущему концу. Когда десятки шагов одного ответа свёрнуты в одну строку и подгрузка вытеснила бы видимую часть, прокрутка вверх показывает кнопку «Показать предыдущие шаги» вместо резкой смены страницы.

В активном чате сразу видны свежая промежуточная заметка и отдельная строка текущего статуса. Если заметок несколько, предыдущие доступны через «Предыдущие шаги и подробности». Открытие журнала не меняет ход запроса. «Ход работы» раскрывает команды и шаги; пользовательский выбор сохраняется при обновлении ответа. Отдельный блок Markdown с меткой `enki-details` отображается как «Технические подробности»: нажатие или Enter показывает исходный диагностический текст без выполнения HTML. Вопросы, риски и необходимые действия должны оставаться в основном тексте.

The SDK owns automatic compaction, configured per runtime in
`Настройки → Агент Enki → Среда выполнения` (on/off; reserve and recent-tail
budgets). Enki never erases messages: a compaction or branch summary is shown as
a summary message while the summarised entries stay in the transcript. The
circular indicator shows the last reported model usage, the model's context
window and the remaining budget. It is not a sum of billing tokens and does not
pretend to know usage before the model reports it; a fresh chat shows "unknown"
until the first answer.

Model windows come from the runtime's model catalogue (the Pi entry of the Hub
catalogue, Enki's own `models.json`, or the SDK built-ins); see
[AI environment](AI-ENVIRONMENT.md). Changing an inference server's window does
not rewrite the catalogue automatically.

**Сжать сейчас** (when idle) submits one durable `compact` command. It always runs
on the chat's **current** model — a different model is refused with a pointer to
model transition. For a Hub-routed model the runtime first takes the Hub lease of
that exact model. Stop cancels it (`cancelled`, history unchanged); an explicitly
expired or replaced Hub lease cancels it the same way with that reason, so a paid
summary never continues without its reservation.

## Switching to a smaller model

Every path that changes the model — an ordinary prompt, a queued prompt, a timer
wake, an explicit model choice — passes the worker's **one** transition:

1. The next request is estimated from the SDK's real messages, system prompt and
   active tool schemas, taking `max(reported usage, estimate)`; unknown usage is
   never treated as "fits".
2. The target budget is its declared window minus its output reserve (declared
   `maxTokens`, at most half the window). A caller budget may only lower it.
3. If system + tools + the new prompt alone exceed the target, the request is
   refused before any inference (shorten the prompt or pick a larger model).
4. Otherwise, if the history does not fit, the **current (source) model**
   summarises it via SDK compaction — under its own Hub lease — and the bounded
   result is verified against the target. Only then is the target prepared (Hub
   lease of the exact target) and selected.

Each step is fenced by Stop/close: nothing reaches the target after a
cancellation or a lost source lease. A refusal keeps the previous model, the
draft and the queue, and explains the recovery (retry, larger model, a new
chat with a bounded handoff, or an explicit context reset). A source summary
that was already persisted is reported as such; it is never replayed. The
original transcript is never truncated or deleted. Progress phases (planning,
summary model, summarising, verifying, target model) are shown in the composer.

When summarizing is impossible or pointless — the source model lost access or
otherwise cannot compact, the history already exceeds the source window, or the
summary still does not fit — the chat question now offers three answers: paid
fallback compaction by another provider's model, **«Сбросить контекст и
продолжить»**, or cancel. The reset answer (and the same-named button in the
model dialog when a refusal returns `reset_context`) sends the equivalent of
`model.transition` with `reset_context: true`: the runtime appends a real SDK
compaction entry **without any model inference** (empty keep-marker), so the
full transcript stays in the chat file and on screen while nothing of the old
context is replayed. The ordinary fit gate re-checks the fresh context before
the target is selected; if even system prompt plus tool schemas do not fit, the
switch is still refused.

## Access

The composer selects **chat-scoped permission rules** evaluated by the runtime
(last match wins). It never automatically approves a pending permission request.

- **По умолчанию:** no chat rules; the runtime default from `Настройки → Агент Enki`
  applies («Спрашивать» is the safe default: an unanswered request is refused).
- **С подтверждением:** reading/search allowed, other tools ask.
- **Только чтение:** reading/search allowed, shell commands and editing denied.
- **Полный доступ:** tools allowed without asking, including outside the project.
- Existing nonstandard rules are displayed as **Свои разрешения** until explicitly changed.

Access may be changed while idle, and also while a turn is **parked on a tool
permission**: the runtime then re-decides that waiting call once by the new rules
(so switching to full access does not ask again). A turn that is streaming keeps
its access until it stops. These are tool permissions, **not an operating-system
sandbox**. A newly created chat uses the selected mode.

«Разрешать Bash в этом чате» запоминает разрешение для следующих вызовов
инструмента `bash` с другими командами и параметрами, включая после перезапуска.
Другие чаты и инструменты сохраняют свои правила. Явный запрет и режим «Только
чтение» имеют приоритет. Уже ожидающие Bash-запросы пересматриваются после
фиксации разрешения, без повторного запуска команд. Прежние разрешения точного
действия при обновлении не расширяются: новый охват требует явного нажатия
кнопки с новой подписью. Для других инструментов «Запомнить это действие»
сохраняет точное сопоставление аргументов.

Ответ отправляется один раз до подтверждения; при потере ответа Enki читает
список ожидающих запросов и не повторяет разрешение автоматически. Этот же
список обновляется после смены режима доступа. События во время чтения имеют
приоритет над снимком, ответы другого компьютера или папки не меняют текущий
чат. MCP управления приложением не объявляет неподтверждённое разрешение выданным.

Подсветка ожидания человека относится только к реальным запросам. Открытый чат
может подтверждать работу своим потоком, пока общий поток переподключается;
для фоновых чатов требуется общий поток. Неподтверждённая связь отмечается
нейтральным значком соединения, а не вопросительным знаком.

## Queue and correction

**Отменить уточнение** withdraws only an undelivered steer. Its command receipt and queue update do not settle the active turn. Enter still queues a new message while that turn runs. Only stopping the session interrupts the underlying work. Restoring a refused text does not send it or duplicate an identical draft.

Enter during generation adds a prompt to the chat's **runtime-owned durable
queue** (maximum 20 items) with its model, variant, attachments, chat and
project. The runtime stores prepared parts and attachments itself; the window
only mirrors queue state. Normal completion dispatches the next item exactly
once, through the same gates and model transition as a manual prompt. Items can
be edited, reordered, removed or sent as a correction. Item operations are scoped
to their chat: an operation on an item that no longer belongs to the open chat
is refused (409) and the window re-reads that chat's queue. Deleting a chat also
removes its queued prompts and remembered permission answers; its timers stay
listed, paused with "chat deleted".

Opening **Изменить** reserves only that item in the runtime before the editor
appears. Items before it keep draining in order; the reserved item and the tail
wait when it reaches the head. Save, Cancel or deleting it releases the
reservation and dispatch continues from that position. Every item in `ready`
can be removed with **×**, including while the editor is open; only an item
already handed to the runtime (`sending`) cannot be deleted. If the window
reloads during an edit, the row is shown as reserved and offers **Снять
удержание**, so a lost editor cannot block the queue permanently.

**Скорректировать сейчас** delivers that item as a steering message to the
running turn. The SDK shows it to the agent at the **next model/tool boundary**;
it cannot retroactively change generated tokens and does not kill an executing
command. If the turn ends before delivery, the item returns to the queue.

While delivery is pending, a compact **Уточнение** card keeps the original text
visible above the composer, with **Ждёт следующего шага агента**. The durable
command ledger is the authority: SDK acceptance alone does not mean the model
has seen the correction. Once the SDK user entry is saved, the card is replaced
by the labelled correction in chat history. Reopening the chat or reconnecting
reconstructs the card; uncertain delivery is explicitly marked and never replayed.
An unavailable status refresh after acceptance does not claim the send failed.

Long-running tools show elapsed time and, when measured from real output events,
time without new output. Repeated identical output does not reset that clock.
No output alone is not proof of a hung process. Disconnected or completed calls
do not animate a running clock. When a command is running, the footer explains
that the agent is waiting for its result.

If progress needs a human action, the agent must first explain what is needed
and ask through `question`, rather than poll devices in a long shell sleep.
Pending questions/permissions show **Ожидает вашего ответа/разрешения** instead
of working spinners. A soft yellow glow attracts attention; reduced-motion
settings retain a static highlight. This does not create additional approval
requirements for actions the owner has already authorized.

Queue guards:

- Durable command ids: a lost acknowledgement is retried under the same id and
  can never execute twice.
- Stop, a pausing error (balance, authentication, explicit Stop) or a pending
  interaction pauses the queue; resuming is an explicit action (optionally with
  the currently selected model).
- An item whose delivery is uncertain is shown as such and is **never replayed
  automatically**: check the history, then drop or requeue it.
- The queue survives window reloads, hidden windows and runtime restarts; it runs
  while the window is hidden or in the tray. A full quit stops dispatch; nothing
  is launched in a burst on the next start.

Timers ("wake-ups") are dispatched by the same runtime: a refused (provably
unsent) wake-up is re-attempted under a new id with back-off and pauses after 4
refusals; a cancelled one is consumed and the next occurs a full interval later;
an uncertain one pauses for the owner to check ([schedules](SCHEDULES.md)).

## Dictation

После начала записи в основном поле сообщения можно переключаться между чатами одного рабочего пространства. Надпись «Диктовка в исходный чат» показывает, что запись продолжается для первоначального черновика. Остановить её можно и в соседнем чате. Смена компьютера, закрытие интерфейса и поля отдельных вопросов не входят в этот режим.

Settings accept a full transcription URL ending in `/audio/transcriptions`, model, optional language, and optional bearer API key. Compatible contract:

```
POST /v1/audio/transcriptions
Content-Type: multipart/form-data
file=<audio>; model=<model>; language=ru; response_format=json

{"text":"Recognized text"}
```

The microphone starts only after a click and system permission. Recording has no total time limit; 30-second thinking pauses are allowed. With live Web Audio level detection it ends after 60 seconds of observed silence. If level detection cannot run, recording still works and the timer tooltip explains that stopping is manual. Sleep/background scheduling gaps do not count as observed silence.

Recognition runs while recording, serially on short independently decodable clips. Natural pauses (650ms, after at least 3 seconds) are preferred; continuous speech is cut into 15-second clips with a 700ms overlap and conservative multiword seam removal. MediaRecorder timeslice blobs are checkpoint parts of one container, not independent ASR inputs. Every clip is saved in the local IndexedDB journal before upload; pending audio and recognized-but-undelivered text stay there after errors. A recovery action resumes in order without re-transcribing text already recognized. Draft text and its receipt are persisted together before removing the corresponding audio. It never automatically sends a chat message.

The original workspace/draft owns audio and text. Navigation stops capture and preserves pending audio for explicit recovery in that draft. Cancellation before microphone permission sends nothing. Once recording has started, stopping retains recognized text and pending audio. Recovery can be retried or explicitly deleted; it is never automatically submitted on startup. Successful audio is removed. Raw audio is not uploaded to Hub or included in preferences. Microphone checkpoint delivery is browser scheduled, so a process/device crash can still lose the most recent unsaved tail; this is recovery protection, not a lossless hardware recorder.

While dictation is active, the composer shows exactly one stop control: a red
record-stop button that finishes capture and starts recognition. The ordinary
white session-stop button is not rendered beside it, so a recording cannot be
mistaken for a running answer. When dictation is idle the white button stops the
session (or cancels preparation) as before; the recording stop and session stop
have distinct accessible names.

Normal quit and update activation stop capture and await final audio persistence, without waiting for ASR or interrupting agents. Native ASR multipart requests keep the existing 25MiB per-request bound, private HTTP/HTTPS policy, redirect rejection and timeout; this is a per-clip transport limit, not a dictation duration limit. The ASR adapter accepts empty text for silence only when the progressive dictation caller permits it. Ordinary attachment transcription retains its missing-text error. Credentials remain memory-only and bound to the ASR endpoint; the journal contains only endpoint/model/language, never keys. A key may need to be entered again before recovery after restart. A native request already received by ASR cannot be recalled; disposed callers ignore late results and keep recoverable audio.

The packaged macOS app contains `NSMicrophoneUsageDescription` and the audio-input
entitlement required by its Hardened Runtime. On this installation the configured
ASR endpoint is GigaAM v3 in CT201 (`192.168.31.59`), and real M4A transcription
has been checked. Capture and cancellation in the installed app were also checked;
the ASR key, when required, remains memory-only. See [settings](SETTINGS.md) and
the [AI environment](AI-ENVIRONMENT.md).
