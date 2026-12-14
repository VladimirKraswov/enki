// Building a job request: the service publishes its contract through /health, and
// the client clamps against exactly that — never against numbers copied into code.
// Keeping it here means the tool schema, Code Mode and the UI all agree by construction.

const DEFAULT_AREA = 1024 * 1024;
const MAX_ASPECT = 6;

const snap = (value, multiple) => Math.floor(value / multiple) * multiple;

/** Which model runs this job: an explicit choice, else the user's default. */
export function pickModel({ health, config, args, editing }) {
  const catalog = Array.isArray(health.models) ? health.models : [];
  const requested = args.model === undefined || args.model === null ? config.default_model : String(args.model);
  if (requested === undefined) return undefined;
  if (!catalog.length) throw Error('Сервис не сообщает список моделей: обновите Enki или не выбирайте модель вручную');
  const chosen = catalog.find((item) => item?.id === requested);
  if (!chosen) throw Error('Неизвестная модель: ' + requested + '. Доступно: ' + catalog.map((item) => item.id).join(', '));
  if (editing && Array.isArray(chosen.modes) && !chosen.modes.includes('image-edit')) {
    throw Error('Модель ' + requested + ' не редактирует изображения; выберите модель с режимом image-edit');
  }
  return requested;
}

/**
 * Size of the picture. An edit without explicit sides keeps the aspect of the
 * source: the reference must not be stretched into a different shape.
 */
function resolveSize(model, args, input) {
  const multiple = model.multiple ?? 16;
  const maxSide = model.max_side ?? 1536;
  const maxPixels = model.max_pixels ?? DEFAULT_AREA;
  let width = args.width ?? 1024;
  let height = args.height ?? 1024;
  if (input && (args.width === undefined || args.height === undefined)
    && Number.isFinite(input.width) && Number.isFinite(input.height) && input.width > 0 && input.height > 0) {
    const ratio = Math.max(1 / MAX_ASPECT, Math.min(MAX_ASPECT, input.width / input.height));
    if (args.width === undefined) width = Math.min(maxSide, Math.max(256, snap(Math.sqrt(DEFAULT_AREA * ratio), multiple)));
    if (args.height === undefined) height = Math.min(maxSide, Math.max(256, snap(width / ratio, multiple)));
    while (width * height > maxPixels) {
      if (width >= height) width -= multiple; else height -= multiple;
    }
  }
  const seed = args.seed ?? 42;
  if (![width, height, seed].every(Number.isInteger) || width < 256 || height < 256 || width > maxSide
    || height > maxSide || width % multiple || height % multiple || width * height > maxPixels
    || seed < 0 || seed > 2147483647) {
    throw Error(`Некорректные размеры или seed: стороны 256–${maxSide}, кратны ${multiple}, вместе не больше ${maxPixels} пикселей`);
  }
  return { width, height, seed };
}

/**
 * The POST /jobs body, validated against the live service.
 *
 * `input` is a resolved source image (bytes, mime, dimensions) or null. Errors are
 * written for the model to act on: they name the accepted range, not an internal name.
 */
export function buildJobPayload({ health, config, args, items = [], input = null }) {
  const model = health.model ?? {};
  const modelId = pickModel({ health, config, args, editing: !!input });
  const qualities = model.qualities ?? {};
  const mode = input ? 'image-edit' : 'text-to-image';
  const preset = model.quality_by_mode?.[mode] ?? model.default_quality ?? 'fast';
  // The expensive preset is opt-in, even when advertised as the edit default.
  const quality = args.quality ?? (preset === 'best' ? (qualities.balanced ? 'balanced' : 'fast') : preset);
  if (Object.keys(qualities).length && !qualities[quality]) {
    throw Error('Неизвестное качество: ' + quality + '. Доступно: ' + Object.keys(qualities).join(', '));
  }
  const variants = args.variants ?? 1;
  if (!Number.isInteger(variants) || variants < 1 || variants > (model.max_variants ?? 1)) {
    throw Error('variants: целое число от 1 до ' + (model.max_variants ?? 1));
  }
  if (variants > 1 && items.length) throw Error('Варианты и набор предметов вместе не поддерживаются');
  const { width, height, seed } = resolveSize(model, args, input);
  const prompt = args.prompt.trim();
  if ((prompt === '@isolate' || prompt.startsWith('@cutout ')) && !health.alpha_modes?.includes(prompt === '@isolate' ? 'isolate' : 'cutout'))
    throw Error('Сервис ещё не поддерживает удаление фона.');
  if (prompt === '@isolate' && (!input || variants !== 1 || args.strength !== undefined || items.length))
    throw Error('Для отделения фона нужен один исходник без strength.');
  if (width * height > DEFAULT_AREA && (input || variants !== 1 || items.length || quality !== 'fast'))
    throw Error('HD доступен для одного изображения из текста в режиме fast.');
  let strength;
  if (input && args.strength !== undefined) {
    if (typeof args.strength !== 'number' || !Number.isFinite(args.strength) || args.strength < 0 || args.strength > 1) {
      throw Error('strength: число от 0 до 1');
    }
    strength = args.strength;
  }
  return {
    prompt,
    ...(items.length ? { items } : {}),
    width, height, seed, quality,
    ...(modelId !== undefined ? { model: modelId } : {}),
    ...(variants > 1 ? { variants } : {}),
    ...(strength !== undefined ? { strength } : {}),
    ...(input ? { source_image: { data_base64: input.bytes.toString('base64') } } : {}),
  };
}

/**
 * Would this stored job be the one our lost POST created? Used only to recover an
 * acknowledgement, never to decide that a new job may be created.
 */
export function isSameRequest(metadata, payload) {
  return metadata?.request?.prompt === payload.prompt
    && JSON.stringify(metadata.request.items ?? []) === JSON.stringify(payload.items ?? [])
    && metadata.request.width === payload.width && metadata.request.height === payload.height
    && metadata.request.seed === payload.seed
    && (!metadata.request.quality || metadata.request.quality === payload.quality)
    && (metadata.request.strength ?? null) === (payload.strength ?? null)
    && metadata.request.source === !!payload.source_image;
}
