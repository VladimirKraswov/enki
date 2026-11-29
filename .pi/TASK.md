# TASK — 2026-11-29: генерация изображений по ТЗ, на существующем оркестраторе / 2.0.160

Задание владельца: разобрать ТЗ на «AI-композер изображений» (V100, Volta SM70) и
взять из него всё полезное, **не строя второй оркестратор** — только на базе
Hub `services/hub/images.py` + ComfyUI на VM 5400. Модели при необходимости можно
менять на новые.

## Что проверено по первичным источникам (то, что ТЗ утверждало)

- PyTorch 2.11 убрал Volta из сборок CUDA 12.8/12.9 — верно, для V100 остаётся cu126.
- Nunchaku INT4 требует минимум Turing (SM75) — верно, для V100 не годится.
- `Qwen/Qwen-Image-2.1-Turbo` существует отдельно от 20B Qwen-Image, лицензия
  `other` (Qwen Research), не Apache; `Tongyi-MAI/Z-Image-Turbo` — `apache-2.0`.
- Сама VM живёт на шиме `volta-forever`: `torch 2.14.1+cu130`, `arch_list` без
  sm_70, карта отчитывается как (7,5), FP16 matmul считается (частично
  эмулированные ядра). Поэтому «просто поменять модель» здесь — не одна строка.

## Сделано

1. **ETA в прогрессе** (`services/hub/images.py`): `progress.eta_seconds` считается
   по интервалу между двумя последними реальными шагами сэмплинга (не по часам и
   не от старта задачи, иначе ETA врал бы на этапе загрузки модели). Аддитивная
   миграция колонок `sampling_last/sampling_step/eta_seconds/sampling_started`.
2. **Один контролируемый retry при OOM**: `is_out_of_memory()` +
   `free_engine_memory()` (POST `/free` → unload + free VRAM) и повтор того же
   промпта ровно один раз; вторая ошибка падает в задачу, не-памятные ошибки не
   повторяются.
3. **Клиент**: `src/components/ImageProgress.tsx`, `ImageJobProgress.tsx`,
   `src/images/jobs.ts` показывают `~21 с` / `~5 мин`, только когда сервис реально
   передал ETA; стиль `.image-job-eta`.
4. `docs/IMAGE-GENERATION.md`: замеры (512² fast тёплый 13.7–14.2 с, 768² fast
   холодный 39.8 с из них ≈25 с подготовка, 768² balanced 55.4 с, пик VRAM
   24.6 ГиБ из 32.8), поведение retry и предупреждение про `volta-forever`.
5. Регрессионные тесты: `test/image-progress.test.ts` (ETA, минуты, ноль не
   показывается) и `services/hub/tests/test_images.py` (+5: прогресс с/без
   интервала, распознавание OOM, один retry, вторая ошибка, отсутствие retry для
   обычных ошибок).

## Проверки

`npm test` — 1442 теста; `npm run build`, `check:architecture`, `check:bundle`;
`services/hub` unittest — 149 OK (2 skipped); `cargo fmt --check`, `cargo test
--locked`, `cargo clippy --all-targets -D warnings` — чисто. Живой канал: сервис
задеплоен на CT 206, `/health` = ready, реальная задача 768² balanced завершилась
за 36.7 с с ETA `шаг 2 → 25 с, шаг 3 → 21 с`.

## Что сознательно НЕ делал

- **Не менял модель на новую.** В VM всё квантовано в GGUF (Qwen-Image-Edit-2511
  Q6_K + Qwen2.5-VL-7B q4_k + Lightning LoRA), а новые архитектуры требуют
  загрузки 12–15 ГБ весов, новых нод ComfyUI и проверки на эмуляции Volta. Ночью
  без владельца это риск сломать единственный рабочий генератор; зафиксированный
  план — сначала бенчмарк текущего, потом кандидаты (Z-Image-Turbo apache-2.0,
  Qwen-Image-2.1-Turbo) в отдельном окружении, SDXL-Lightning — как контрольная
  база, а не как замена по умолчанию.
- Не добавлял FastAPI/Redis/второй воркер: очередь, прогресс по WebSocket, история
  и отмена уже есть в `images.py`.
