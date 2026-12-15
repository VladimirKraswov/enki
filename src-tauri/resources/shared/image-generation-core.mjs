// The image tools of the Enki agent: one dispatcher over the generation service.
//
// Everything mechanical lives next door and is reused by the tool schema, Code Mode
// and the UI: `image-generation-http` (transport and error wording), `image-generation-png`
// (what we accept and where it is stored), `image-generation-request` (the job body,
// clamped against the service's own /health contract). This file decides only *what
// happens*: which tool was called, which session context it belongs to, and when a
// job may be created at all.
import fs from 'node:fs/promises';
import { isIP } from 'node:net';
import { imageContext, imageBytes, reserveImage, recordImage, latestImage, rememberImage, withImageState } from './image-generation-context.mjs';
import { bounded, wait, createRequest } from './image-generation-http.mjs';
import { JOB_ID, BAD_JOB_ID, IMAGE_NAME, assertPng, saveImage, readStoredImage, sha256 } from './image-generation-png.mjs';
import { buildJobPayload, isSameRequest } from './image-generation-request.mjs';

export { bounded };

const TERMINAL = ['completed', 'failed', 'cancelled'];
/** Generations allowed per human message, corrections included. */
const ATTEMPT_LIMIT = 2;

export function validateConfig(c) {
  if (!c || typeof c.enabled !== 'boolean' || typeof c.endpoint !== 'string' || !c.endpoint) throw Error('Некорректные настройки генератора');
  const u = new URL(c.endpoint);
  const ip = isIP(u.hostname) === 4 ? u.hostname.split('.').map(Number) : [];
  const local = u.hostname === 'localhost' || ip.length === 4 && (ip[0] === 127 || ip[0] === 10 || ip[0] === 192 && ip[1] === 168 || ip[0] === 172 && ip[1] >= 16 && ip[1] <= 31);
  if (u.username || u.password || u.search || u.hash || !(u.protocol === 'https:' || u.protocol === 'http:' && local)) throw Error('Используйте HTTPS либо HTTP локальной сети, без ключа в URL');
  const model = typeof c.default_model === 'string' && /^[a-z0-9._-]{1,64}$/.test(c.default_model) ? c.default_model : undefined;
  return { enabled: c.enabled, endpoint: u.href.replace(/\/$/, ''), ...(model ? { default_model: model } : {}) };
}

let requestSequence = 0;
/** Order generations by invocation, not by whichever async config/context read finished first. */
const nextRequestOrder = () => Date.now() * 1000 + (++requestSequence % 1000);

export function createImages({ configFile, cwd = process.cwd(), fetcher = fetch, token = () => process.env.ENKI_IMAGE_API_KEY || '', stateTransaction }) {
  const config = async () => {
    const stat = await fs.lstat(configFile).catch(() => { throw Error('Сначала сохраните настройки генератора в Enki → Изображения'); });
    if (stat.isSymbolicLink() || stat.size > 16384) throw Error('Конфигурация генератора недоступна');
    const parsed = validateConfig(JSON.parse(await fs.readFile(configFile, 'utf8')));
    if (!parsed.enabled) throw Error('Включите генерацию изображений в настройках Enki');
    return parsed;
  };
  const request = createRequest({ fetcher, token, keyOrigin: process.env.ENKI_IMAGE_KEY_ORIGIN, hubOrigin: process.env.ENKI_IMAGE_HUB_ORIGIN, hubCa: process.env.ENKI_IMAGE_HUB_CA });

  /** The engine is ready when ComfyUI answers; 'degraded' means it is down. */
  const ready = async (c, signal) => {
    const deadline = Date.now() + 15000;
    for (;;) {
      const health = await request(c, '/health', { signal, timeout: 12000 });
      if (health?.status === 'ready') return health;
      if (Date.now() >= deadline) throw Error('Движок генерации не отвечает. Задание не создано; повторите позже.');
      await wait(1000, signal);
    }
  };

  /** A lost acknowledgement is recovered from the queue, never by sending a new POST. */
  const recover = async (c, payload, signal) => {
    for (const state of ['running', 'queued']) {
      const list = await request(c, '/jobs?state=' + state + '&limit=20', { signal });
      for (const job of list?.items ?? []) {
        const metadata = await request(c, '/jobs/' + job.id + '/metadata', { signal });
        if (isSameRequest(metadata, payload)) return job;
      }
    }
    throw Error('Запрос мог быть отправлен, но подтверждение потеряно, а подходящей задачи в очереди нет. Создайте задание с новым request_key только если готовы к дублю.');
  };

  return async (name, args = {}, signal, onStatus) => {
    const order = nextRequestOrder();
    const c = await config();
    const context = args.__enkiImageContext && name !== 'image_status' && name !== 'cancel_image'
      ? await imageContext(configFile, cwd, args.__enkiImageContext) : null;
    if (context && stateTransaction) context.transaction = stateTransaction;
    const requireContext = () => {
      if (!context) throw Error('Для рисования и редактирования отправьте запрос из обновлённого Enki. Нужен контекст текущей сессии.');
      return context;
    };
    if (args.include_vision && context?.supportsVision !== true) {
      throw Error('Текущая модель не поддерживает Vision. Повторите чтение с include_vision=false; не утверждайте, что видели изображение.');
    }

    /** The picture an edit starts from: a fresh attachment or the last result. */
    const source = async (ref) => {
      const ctx = requireContext();
      if (typeof ref !== 'string') throw Error('Выберите исходник через image_inputs: attachment:1 или latest');
      if (/^attachment:[1-4]$/.test(ref)) {
        if (ctx.imagesFromPrevious && ctx.unsupported?.length) throw Error('Новое вложение не подходит для редактирования. Старый исходник не будет использован вместо него; приложите PNG, JPEG или WebP.');
        const input = ctx.images[Number(ref.split(':')[1]) - 1];
        if (!input) throw Error('В текущем сообщении нет такого вложения. Вызовите image_inputs.');
        return { bytes: imageBytes(input.data, input.mime), mime: input.mime, ref, sha256: input.sha256, width: input.width, height: input.height };
      }
      const latest = await latestImage(ctx);
      if (ref !== 'latest' || !latest) throw Error('Последней генерации в этой сессии ещё нет. Прикрепите изображение или сначала сгенерируйте его.');
      let raw;
      try {
        raw = await readStoredImage(cwd, latest.job_id, latest.name);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        // Not on disk (another machine generated it, or it was cleaned up): the
        // service still has the file, so ask it back rather than giving up.
        raw = await request(c, '/jobs/' + latest.job_id + '/images/' + latest.name, { signal, raw: true });
        if (!raw) throw Error('Файл прошлого результата уже удалён сервисом; приложите исходник заново.');
      }
      if (sha256(raw) !== latest.sha256) throw Error('Исходный результат изменился. Перерисовка не запускалась.');
      const size = assertPng(raw);
      imageBytes(raw.toString('base64'), 'image/png');
      return { bytes: raw, mime: 'image/png', ref, sha256: latest.sha256, job_id: latest.job_id, width: size.width, height: size.height };
    };

    if (name === 'animate_sprite' || name === 'audit_sheet' || name === 'detect_pose') {
      const ctx = requireContext();
      const input = await source(args.source ?? 'latest');
      const {animation} = await import('./animation.mjs');
      return animation(name,args,ctx,input,signal,rgb=>request(c,'/pose',{method:'POST',body:{rgb},signal,timeout:15000}));
    }

    if (name === 'image_inputs') {
      const ctx = requireContext(), latest = await latestImage(ctx);
      const attempts = await withImageState(ctx, state => state.requests[ctx.messageID]?.length ?? 0);
      const inputs = ctx.images.map((input, index) => ({ source: 'attachment:' + (index + 1), name: input.name, mime: input.mime, sha256: input.sha256, width: input.width, height: input.height }));
      return {
        inputs, inputs_from_previous_message: ctx.imagesFromPrevious === true,
        latest: latest ? { source: 'latest', job_id: latest.job_id } : null,
        unsupported: ctx.unsupported ?? [], can_review: ctx.supportsVision === true,
        attempts_remaining: Math.max(0, ATTEMPT_LIMIT - attempts),
        note: 'Используйте edit_image с точным source. Для «поменяй результат» source=latest; для «заново перерисуй исходник» attachment:N. Для просмотра последней генерации вызовите get_images(latest.job_id, include_vision=true), только если can_review=true. Максимум две генерации на одно сообщение пользователя. Перерисовка всего кадра; точечная замена объектов не гарантируется.',
      };
    }

    if (name === 'image_status') {
      if (!args.job_id) return await request(c, '/health', { signal, timeout: 12000 });
      if (!JOB_ID.test(args.job_id)) throw Error(BAD_JOB_ID);
      const end = Date.now() + Math.max(0, Math.min(20, Number(args.wait_seconds ?? 20))) * 1000;
      let state;
      do {
        state = await request(c, '/jobs/' + args.job_id, { signal });
        onStatus?.(state);
        if (!state || TERMINAL.includes(state.state) || Date.now() >= end) break;
        await wait(1000, signal);
      } while (Date.now() <= end);
      return state;
    }

    if (name === 'cancel_image') {
      if (!JOB_ID.test(args.job_id)) throw Error(BAD_JOB_ID);
      return await request(c, '/jobs/' + args.job_id, { method: 'DELETE', signal });
    }

    if (name === 'generate_image' || name === 'generate_icon_pack' || name === 'edit_image') {
      const ctx = requireContext();
      if (typeof args.prompt !== 'string' || !args.prompt.trim() || args.prompt.length > 2000
        || typeof args.request_key !== 'string' || !args.request_key || args.request_key.length > 160) {
        throw Error('Нужны короткий prompt и стабильный request_key');
      }
      const items = name === 'generate_icon_pack' ? args.items : [];
      if (!Array.isArray(items) || items.length > 8 || name === 'generate_icon_pack' && !items.length
        || items.some(item => typeof item !== 'string' || !item.trim() || item.length > 160)) {
        throw Error('В наборе должно быть от 1 до 8 кратких описаний');
      }
      const input = name === 'edit_image' ? await source(args.source) : null;
      if (input?.job_id && args.prompt.trim() === '@isolate' && args.strength === undefined && (args.variants??1)===1) {
        const previous = await withImageState(ctx,state=>state.matte);
        if (previous?.id===input.job_id && previous.hash===input.sha256 && previous.message===ctx.messageID)
          return {id:input.job_id,state:'completed',reused:true,note:'Фон уже удалён. Используйте исходный PNG, попытка не потрачена.'};
      }
      if (input && items.length) throw Error('Редактирование принимает один исходник и один prompt, без набора');
      const health = await ready(c, signal);
      const payload = buildJobPayload({ health, config: c, args, items, input });
      const reserved = await reserveImage(ctx, args.request_key,
        { ...payload, ...(input ? { source_image: { sha256: input.sha256, ref: input.ref } } : {}) }, order, args.correction_reason);
      if (reserved.cached) return reserved.cached;
      if (reserved.pending) {
        const previous = await recover(c, payload, signal);
        await recordImage(ctx, args.request_key, previous);
        return previous;
      }
      const result = await request(c, '/jobs', { method: 'POST', body: payload, signal, timeout: 60000 });
      if (!result?.id) throw Error('Сервис не вернул идентификатор задания; проверьте очередь перед повтором.');
      await recordImage(ctx, args.request_key, result);
      return reserved.correction_reason ? { ...result, correction_reason:reserved.correction_reason } : result;
    }

    if (name === 'get_images') {
      if (!JOB_ID.test(args.job_id)) throw Error('Некорректное задание');
      const state = await request(c, '/jobs/' + args.job_id, { signal });
      if (!state) throw Error('Задание не найдено');
      if (!TERMINAL.includes(state.state)) return state;
      if (!Array.isArray(state.images) || state.images.length > 8) throw Error('Некорректный список изображений');
      const images = [], vision = [];
      // Automatic review never forwards an arbitrary job or another turn's pixels.
      const review = context && state.state === 'completed' ? await withImageState(context, store => {
        const rows = store.requests[context.messageID] ?? [];
        const index = rows.findIndex(row => (row.result?.id ?? row.result?.job_id) === args.job_id);
        if (index < 0) return null;
        return { attempt:index+1, attempts:rows.length, ...(rows[index].correction_reason ? {
          correction_reason:rows[index].correction_reason, previous_id:rows[0].result?.id
        } : {}) };
      }) : null;
      const attempts = review?.attempts ?? 0;
      const auto = args.auto_review === true && context?.supportsVision === true && attempts > 0;
      for (const image of state.images) {
        if (!image || typeof image.name !== 'string' || !IMAGE_NAME.test(image.name)) throw Error('Некорректное имя файла');
        const raw = await request(c, '/jobs/' + args.job_id + '/images/' + image.name, { signal, timeout: 120000, raw: true });
        if (!raw?.length) throw Error('Сервис не вернул файл изображения');
        const url = await saveImage(cwd, args.job_id, image.name, raw);
        if (context && state.state === 'completed' && image.name === 'image-01.png') await rememberImage(context, args.job_id, image.name, raw);
        const cutout = image.prompt === '@isolate' || (typeof image.prompt === 'string' && image.prompt.startsWith('@cutout '));
        const matte = cutout ? (await import('./motion-png.mjs')).matteReport(raw) : undefined;
        if (context && attempts && image.name==='image-01.png' && matte?.clear>0 && matte.subject>0)
          await withImageState(context,state=>{state.matte={id:args.job_id,hash:sha256(raw),message:context.messageID};});
        images.push({ name: image.name, url, prompt: image.prompt, seed: image.seed, ...assertPng(raw), bytes: raw.length,
          ...(raw[25] === 6 || raw[25] === 4 ? { alpha:true } : {}), ...(matte ? {matte} : {}) });
        if (args.include_vision || (auto && !vision.length)) vision.push(raw.toString('base64'));
      }
      const metadata = state.state === 'completed' && images.length
        ? await request(c, '/jobs/' + args.job_id + '/metadata', { signal }).catch(() => null) : null;
      return {
        enkiImages: 1, status: state.state, images, vision,
        ...(attempts ? { review: {
          ...review, images_supplied: vision.length, attempts_remaining: Math.max(0, ATTEMPT_LIMIT - attempts),
          instruction: !vision.length ? 'Пиксели не переданы. Не заявляй о визуальной проверке и не перерисовывай вслепую.'
            : attempts >= ATTEMPT_LIMIT ? 'Сравни с первой версией и запросом, укажи лучший вариант и остаточные недостатки. Стоп: больше не генерируй.'
            : 'Проверь переданные пиксели: предметы, количество, цвет, текст, стиль и сохранность исходника. При явном нарушении скажи пользователю, что не так, исправь один раз с correction_reason по-русски (что не так и что меняешь, до 240 символов), иначе заверши.'
        } } : {}),
        variant: images.length > 1 ? 'set' : undefined,
        ...(metadata?.request?.prompt === '@isolate'
          ? {model:'BiRefNet', inference:{model:'BiRefNet',operation:'foreground-mask'}}
          : {model:metadata?.inference?.model, inference:metadata?.inference}),
        source: metadata?.request?.source ? { mode: 'image-edit', strength: metadata.request.strength ?? null } : undefined,
        error: state.error,
        note: 'PNG сохранены в .enki/generated-images. Для следующей правки этого результата используйте edit_image(source=latest). Не более двух генераций на одну просьбу, включая исправления. Проверяйте результат только при поддержке Vision.',
      };
    }

    throw Error('Неизвестный инструмент');
  };
}
