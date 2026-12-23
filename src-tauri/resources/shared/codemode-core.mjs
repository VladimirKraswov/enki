// Each Code Mode invocation runs in an expendable, credential-free process.
// The host owns the image service; only bounded JSON for named SDK operations
// crosses the process boundary. The VM receives realm-native functions.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";

export const CODE_MAX_BYTES = 8 * 1024;
export const CODE_TIMEOUT_MS = 345_000;
export const DRAW_TIMEOUT_MS = 5.5 * 60_000;
export const RESULT_MAX_BYTES = 64 * 1024;
const MAX_CALLS = 32;
const CANCELLED = "Действие отменено.";
const CODE_LIMIT = "Код слишком большой. Лимит — 8 КиБ UTF-8.";
const RESULT_LIMIT = "Результат слишком большой. Верните краткий объект до 64 КиБ UTF-8.";
const SERVICE_ERROR = "Сервис изображений не выполнил запрос. Проверьте связь и состояние задания.";
const TIMEOUT = "Скрипт достиг лимита времени. Если задание принято, проверьте его через $.image.status.";
const METHODS = ["draw", "generate", "edit", "status", "get", "cancel", "inputs", "animate", "audit", "pose"];
const TERMINAL = new Set(["completed", "failed", "cancelled"]);
const JOB_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
/** Фразы сервиса и настроек, которые можно показать: они описывают состояние сервиса
 * и действие владельца, а не внутренности хоста. Всё остальное остаётся приватным
 * (regression: shared/test/codemode.test.mjs «keeps host errors private»). */
const TRANSPORT_REASON = /^(Генератор HTTP \d{3}|Соединение с генератором|Сервис вернул некорректный JSON|Слишком большой ответ генератора|Сервис отклонил размер запроса|Сервис сообщил об ошибке задания|Сервис не вернул идентификатор задания|Движок генерации не отвечает|Запрос мог быть отправлен|Некорректные настройки генератора|Конфигурация генератора недоступна|Включите генерацию изображений|Сначала сохраните настройки генератора|Используйте HTTPS либо HTTP локальной сети|Для рисования и редактирования отправьте запрос|Выберите исходник через image_inputs|Новое вложение не подходит|В текущем сообщении нет такого вложения|Последней генерации в этой сессии|Файл прошлого результата|Исходный результат изменился|Нужны короткий prompt|В наборе должно быть|Редактирование принимает один|Ожидание отменено)/;
/** Коды Node при рукопожатии TLS: запрос не ушёл, значит дубли задания не будет. */
const TLS_TRUST = /DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT|CERT_HAS_EXPIRED|ERR_TLS_CERT_ALTNAME_INVALID|self[- ]signed|unable to verify/i;
const stop = (signal) => { if (signal?.aborted) throw new PublicError(CANCELLED); };
export class PublicError extends Error {}

function sleep(ms, signal) {
  stop(signal);
  return new Promise((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(new PublicError(CANCELLED)); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", abort); resolve(); }, ms);
    signal?.addEventListener("abort", abort, { once: true });
  });
}

const GENERATED_OPTIONS = ["model", "quality", "width", "height", "seed", "variants", "request_key", "correction_reason"];
function optionsOf(input, keys) {
  if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some(key => !keys.includes(key)))
    throw new PublicError("Некорректные параметры изображения. Сверьте сигнатуру через code_search.");
  if (input.correction_reason !== undefined && (typeof input.correction_reason !== 'string' || !input.correction_reason.trim() || input.correction_reason.length > 240))
    throw new PublicError('correction_reason: одна короткая фраза о расхождении с запросом, до 240 символов.');
  if (input.quality !== undefined && !["fast", "balanced", "best"].includes(input.quality))
    throw new PublicError("quality должен быть fast, balanced или best.");
  if (input.source !== undefined && !["latest", "attachment:1", "attachment:2", "attachment:3", "attachment:4"].includes(input.source))
    throw new PublicError("Выберите исходник через $.image.inputs(): latest или attachment:1–4.");
  return input;
}
function jobId(job) {
  const id = typeof job === "string" ? job : job?.job_id ?? job?.id ?? job?.jobId;
  if (typeof id !== "string" || !id.trim() || id.length > 128)
    throw new PublicError("Нужен id задания: строка или объект с полем id, job_id или jobId.");
  return id;
}

const PHASES = new Set(["queued", "prepare", "upload", "sampling", "done", "cancelled", "failed"]);
const number = value => typeof value === "number" && Number.isFinite(value) ? value : undefined;
export function imageProgress(value) {
  const { id, state, mode, width, height, progress } = value ?? {};
  if (typeof id !== "string" || typeof state !== "string") return null;
  const phase = PHASES.has(progress?.phase) ? progress.phase : undefined;
  return {
    id, state, mode: typeof mode === "string" ? mode : undefined, width: number(width), height: number(height),
    progress: progress ? {
      phase,
      step: number(progress.step),
      steps: number(progress.steps),
      percent: number(progress.percent),
      // The ETA is measured by the service from real step intervals. Dropping it
      // here made the live card silent: it shows a measured ETA or nothing, and the
      // stream that feeds it while Code Mode waits came through this function.
      // A field the service did not measure stays absent rather than nullish: the
      // card distinguishes "no measurement yet" from a value, and so do the tests
      // of this contract.
      ...(number(progress.eta_seconds) === undefined ? {} : { eta_seconds: number(progress.eta_seconds) }),
      // The same holds for the flag that an intermediate frame exists: without it
      // the live card never learns that a coarse picture is ready to be shown.
      ...(progress.preview === true ? { preview: true } : {}),
    } : undefined,
  };
}

/** Trusted host-side SDK. Option checks precede requests and use the runtime's
 * session identity, independent of any object constructed by the script. */
export function makeImageApi(run, context, signal, onProgress, onVision) {
  const reasons = new Map();
  const report = (result) => {
    const progress = imageProgress(result);
    if (progress && reasons.has(progress.id)) progress.correction_reason = reasons.get(progress.id);
    if (progress) onProgress?.(progress);
  };
  const call = async (name, args) => {
    stop(signal);
    let result;
    try { result = await run(name, { ...args, __enkiImageContext: context }, signal, name === "image_status" ? report : undefined); }
    catch (error) {
      stop(signal);
      const reason = String(error?.message ?? "");
      if (reason.startsWith('Контекст изображений этой сессии недоступен.') || error?.code==='ENOENT' && name==='generate_image')
        throw new PublicError('Enki не подготовила контекст изображений этого чата. Проверьте версию Runtime и способ передачи задания. Не повторяйте генерацию автоматически.');
      if (reason.startsWith('Спрайт:')) throw new PublicError(reason.slice(0,240));
      if (/\b413\b|слишком (?:больш|велик)/i.test(reason))
        throw new PublicError("Сервис отклонил размер запроса. Уменьшите исходное изображение или параметры запроса.");
      if (reason.startsWith("Текущая модель не поддерживает Vision."))
        throw new PublicError("Модель не поддерживает Vision. Запросите ссылки с includeVision=false.");
      if (reason.startsWith("Достигнут предел"))
        throw new PublicError("Достигнут предел попыток генерации для этой просьбы. Проверьте существующее задание.");
      if (reason.startsWith("Некорректный идентификатор задания"))
        // The service-side message already explains the expected shape; swallowing
        // it into "не найдено" sent the model off to invent a new id.
        throw new PublicError(reason.slice(0, 300));
      if (reason.startsWith("Задание не найдено"))
        throw new PublicError("Задание не найдено. Проверьте id из generate или edit — без пробелов и сокращений.");
      // Песочница не видит внутренних сообщений хоста — так задумано. Но отказ
      // сертификата и фразы настроек скрыть за «проверьте связь» означало отправить
      // модель гадать: «нарисуй баннер» выглядел как неработающая генерация, и агент
      // уходил greppать диск вместо того, чтобы повторить заявку.
      if (TLS_TRUST.test(`${error?.cause?.code ?? ""} ${error?.cause?.message ?? ""}`))
        throw new PublicError(`${SERVICE_ERROR} Причина: сертификат генератора не доверен в этом процессе, запрос не был отправлен.`);
      if (TRANSPORT_REASON.test(reason))
        throw new PublicError(`${SERVICE_ERROR} Причина: ${reason.replace(/\s+/g, " ").trim().slice(0, 200)}`);
      throw new PublicError(SERVICE_ERROR);
    }
    stop(signal);
    if (result?.id && result.correction_reason) reasons.set(result.id, result.correction_reason);
    if (name !== "get_images" && name !== "image_inputs") report(result);
    if (!result?.error) return result;
    return { ...result, error: { message: "Сервис сообщил об ошибке задания. Проверьте состояние сервиса и параметры изображения." } };
  };
  const api = {
    async generate(prompt, opts = {}) {
      const { preset, ...params } = optionsOf(opts, [...GENERATED_OPTIONS, 'preset']);
      opts = params;
      if (preset !== undefined) {
        const sizes = new Map([['draft', 512], ['icon', 512], ['sprite', 512], ['detail', 1024], ['hd', 1536]]);
        if (!sizes.has(preset) || opts.width !== undefined || opts.height !== undefined)
          throw new PublicError('preset: draft, icon, sprite, detail или hd вместо width и height.');
        opts.width = sizes.get(preset);
        opts.height = preset === 'hd' ? 1024 : opts.width;
        if (preset === 'icon' || preset === 'sprite') {
          const style = preset === 'sprite' ? 'Pixel art platform game sprite, full body, bold silhouette' : 'Clean readable app icon, simple silhouette';
          const cutout = typeof prompt === 'string' && prompt.startsWith('@cutout ');
          prompt = `${cutout ? '@cutout ' : ''}${style}. ${cutout ? prompt.slice(8) : prompt}. One centered subject, clear margin. Solid uniform chroma key background contrasting with the subject, no shadow, no floor, no text.`;
        }
      }
      return call("generate_image", { ...opts, prompt, request_key: opts.request_key ?? `cm-${randomUUID()}` });
    },
    async edit(instruction, opts = {}) {
      opts = optionsOf(opts, [...GENERATED_OPTIONS, "source", "strength"]);
      return call("edit_image", { ...opts, prompt: instruction, source: opts.source ?? "latest", request_key: opts.request_key ?? `cm-${randomUUID()}` });
    },
    async status(job, waitSeconds = 20) {
      if (typeof waitSeconds !== "number" || !Number.isFinite(waitSeconds) || waitSeconds < 0 || waitSeconds > 20)
        throw new PublicError("Ожидание статуса должно быть от 0 до 20 секунд.");
      return call("image_status", { job_id: jobId(job), wait_seconds: waitSeconds });
    },
    async get(job, includeVision) {
      if (includeVision !== undefined && typeof includeVision !== "boolean") throw new PublicError("includeVision должен быть true или false.");
      const id = jobId(job);
      const value = await call("get_images", { job_id: id, include_vision: includeVision === true,
        ...(includeVision === undefined && onVision ? { auto_review: true } : {}) });
      if (!value || typeof value !== "object" || Array.isArray(value)) return value;
      const { vision, ...result } = value;
      if (includeVision !== false && Array.isArray(vision) && vision.length) onVision?.(vision);
      return typeof result.status === "string" ? { id, state: result.status, ...result } : result;
    },
    async cancel(job) { return call("cancel_image", { job_id: jobId(job) }); },
    async inputs() { return call("image_inputs", {}); },
    async pose(opts = {}) { return call('detect_pose', optionsOf(opts,['source','joints','clean'])); },
    async animate(opts = {}) {
      const {vision,...result} = await call('animate_sprite',optionsOf(opts,['source','size','frames','motions','fps','hip','split','shoulder','view','pose','joints','restore','clean','near','armWidth']));
      if (vision?.length) onVision?.(vision);
      return result;
    },
    async audit(opts = {}) { return call('audit_sheet',optionsOf(opts,['source','frames','loop'])); },
    async draw(prompt, opts = {}) {
      opts = optionsOf(opts, [...GENERATED_OPTIONS, "preset", "include_vision"]);
      const { include_vision, ...generation } = opts;
      if (include_vision !== undefined && typeof include_vision !== "boolean") throw new PublicError("include_vision должен быть true или false.");
      const job = await api.generate(prompt, generation);
      if (!job?.id) throw new PublicError("Сервис не вернул задание.");
      if (job.state === "completed") return api.get(job.id, include_vision);
      if (TERMINAL.has(job.state)) return job;
      const deadline = Date.now() + DRAW_TIMEOUT_MS;
      // Fetching the finished PNGs must also fit into this call.
      const reserveSeconds = 20;
      let last;
      while (Date.now() < deadline) {
        const remaining = Math.max(0, (deadline - Date.now()) / 1000);
        const state = await api.status(job.id, Math.min(15, remaining));
        if (state?.state === "completed") return api.get(job.id, include_vision);
        if (TERMINAL.has(state?.state)) return state;
        last = state;
        // The service measures the ETA from real step intervals. When it says the
        // frame needs more time than this call has left, that is said at once:
        // polling until the sandbox kills the script would trade a clear answer for
        // a timeout text. The card in the chat keeps watching the job either way,
        // so the picture still arrives without the agent.
        const eta = number(state?.progress?.eta_seconds);
        if (eta !== undefined && eta + reserveSeconds > remaining) {
          return {
            id: job.id, state: "pending", progress: state.progress,
            note: `По замерам сервиса рисование займёт ещё ~${Math.round(eta)} с, а у этого вызова осталось ~${Math.round(remaining)} с. Задание продолжается: проверьте $.image.status(job.id), затем $.image.get(job.id). Новое задание с другим request_key потратит вторую попытку на эту просьбу.`,
          };
        }
        await sleep(1000, signal);
      }
      return {
        id: job.id, state: "pending", ...(last?.progress ? { progress: last.progress } : {}),
        note: "Время ожидания истекло, задание продолжается на сервисе. Продолжите проверку через $.image.status(job), затем $.image.get(job). Новое задание с другим request_key потратит вторую попытку на эту просьбу.",
      };
    },
  };
  return api;
}

// The source of these functions is loaded in a fresh child process. Code in
// the VM receives no objects or callable bridges from the child host realm.
function sandbox(methods, maxCalls) {
  const stringify = JSON.stringify.bind(JSON), parse = JSON.parse.bind(JSON);
  const promises = new Map(), approvedErrors = new WeakSet(), calls = [];
  let next = 0, result = null;
  const image = {};
  for (const method of methods) image[method] = (...args) => new Promise((resolve, reject) => {
    if (next >= maxCalls) {
      const error = new Error(`Лимит вызовов SDK за скрипт — ${maxCalls}. Разделите работу на несколько шагов.`);
      approvedErrors.add(error);
      reject(error);
      return;
    }
    const input = stringify(args);
    const id = ++next;
    promises.set(id, { resolve, reject });
    calls.push({ id, method, args: input });
  });
  // Binary data stays with the trusted service. Exclude the ordinary APIs
  // that allocate large backing stores outside V8's bounded old-space.
  for (const name of Object.getOwnPropertyNames(globalThis)) {
    if (/^(?:ArrayBuffer|SharedArrayBuffer|DataView|WebAssembly|(?:Uint|Int|Float|BigInt|BigUint)\d+(?:Clamped)?Array)$/.test(name))
      Object.defineProperty(globalThis, name, { value: undefined, configurable: false, writable: false });
  }
  Object.defineProperty(globalThis, "$", { value: Object.freeze({ image: Object.freeze(image) }) });
  Object.defineProperty(globalThis, "console", { value: Object.freeze({ log() {}, warn() {}, error() {} }) });
  return {
    async run(fn) {
      try {
        const value = await fn();
        const output = stringify(value === undefined ? null : value);
        result = output === undefined ? { error: "Верните значение, совместимое с JSON." } : { output };
      } catch (error) {
        result = { error: approvedErrors.has(error) ? error.message : "Ошибка скрипта. Проверьте выражения и сигнатуры в code_search." };
      }
    },
    reply(raw) {
      const answer = parse(raw), pending = promises.get(answer.id);
      if (!pending) return;
      promises.delete(answer.id);
      if (answer.error) {
        const error = new Error(answer.error); approvedErrors.add(error); pending.reject(error);
      } else pending.resolve(parse(answer.output));
    },
    drain() { return stringify({ calls: calls.splice(0), result }); },
  };
}

function isolatedWorker(setup, methods, maxBytes, maxCalls) {
  const vm = require("node:vm");
  const key = "__" + require("node:crypto").randomUUID().replaceAll("-", "");
  const realm = vm.createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false }, microtaskMode: "afterEvaluate" });
  const evaluate = source => vm.runInContext(source, realm, { timeout: 1500, filename: "codemode.js" });
  const tell = message => process.send?.(message, () => {});
  let active = false;
  evaluate(`const ${key} = (${setup.toString()})(${JSON.stringify(methods)}, ${maxCalls})`);
  const drain = () => {
    const raw = evaluate(`${key}.drain()`);
    if (Buffer.byteLength(raw, "utf8") > maxBytes * 3) return tell({ type: "result", limit: true });
    const { calls, result } = JSON.parse(raw);
    if (result) {
      if (typeof result.output === "string" && Buffer.byteLength(result.output, "utf8") > maxBytes)
        return tell({ type: "result", limit: true });
      return tell({ type: "result", ...result, pending: calls.length > 0 });
    }
    if (calls.length > maxCalls) return tell({ type: "result", limit: true });
    for (const call of calls) tell({ type: "call", ...call });
  };
  process.on("message", message => {
    try {
      if (!active && message?.type === "start" && typeof message.code === "string") {
        active = true;
        let script;
        try { script = new vm.Script(`${key}.run(async function () { "use strict";\n${message.code}\n})`); }
        catch { tell({ type: "result", error: "Синтаксическая ошибка. Введите тело async-функции." }); return; }
        script.runInContext(realm, { timeout: 1500 });
      } else if (active && message?.type === "reply") {
        evaluate(`${key}.reply(${JSON.stringify(JSON.stringify(message))})`);
      } else return;
      drain();
    } catch (error) {
      tell({ type: "result", error: error?.code === "ERR_SCRIPT_EXECUTION_TIMEOUT"
        ? "Скрипт превысил лимит вычислений." : "Скрипт вернул недопустимый результат." });
    }
  });
}
const workerSource = `(${isolatedWorker.toString()})(${sandbox.toString()},${JSON.stringify(METHODS)},${RESULT_MAX_BYTES},${MAX_CALLS})`;

export async function execute(code, run, context, signal, options = {}) {
  if (typeof code !== "string") return { ok: false, error: "Код должен быть строкой." };
  if (Buffer.byteLength(code, "utf8") > CODE_MAX_BYTES) return { ok: false, error: CODE_LIMIT };
  if (!code.trim()) return { ok: false, error: "Пустой код." };
  if (signal?.aborted) return { ok: false, error: CANCELLED };

  const operation = new AbortController();
  let lastJob;
  const api = makeImageApi(run, context, operation.signal, status => {
    if (JOB_ID.test(status.id)) lastJob = status.id;
    options.onProgress?.(status);
  }, options.onVision);
  return new Promise(resolve => {
    const child = spawn(process.execPath, ["--permission", "--max-old-space-size=64", "--max-semi-space-size=4",
      "--input-type=commonjs", "--eval", workerSource], {
      env: {}, windowsHide: true, stdio: ["ignore", "ignore", "ignore", "ipc"], serialization: "json",
    });
    let done = false, calls = 0, outstanding = 0;
    const abort = () => finish({ ok: false, error: CANCELLED });
    const timer = setTimeout(() => finish({ ok: false, error: lastJob ? `${TIMEOUT} Последнее задание: ${lastJob}.` : TIMEOUT }),
      options.timeoutMs ?? CODE_TIMEOUT_MS);
    function finish(result) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      operation.abort();
      if (child.connected) child.disconnect();
      if (child.exitCode === null && child.signalCode === null) child.kill();
      resolve(result);
    }
    const send = (message) => {
      if (!done && child.connected) child.send(message, error => {
        if (error) finish({ ok:false, error:"Не удалось связаться с процессом Code Mode." });
      });
    };
    signal?.addEventListener("abort", abort, { once: true });
    child.on("error", () => finish({ ok:false, error:"Не удалось запустить процесс Code Mode." }));
    child.once("exit", () => finish({ ok:false, error:"Процесс Code Mode завершился. Упростите скрипт или проверьте лимит памяти." }));
    child.on("message", message => {
      if (done) return;
      if (message?.type === "result") {
        if (message.limit) finish({ ok:false,error:RESULT_LIMIT });
        else if (message.error) finish({ ok:false,error:message.error });
        else if (outstanding || message.pending) finish({ ok:false,error:"Дождитесь каждого вызова SDK с помощью await." });
        else {
          try {
            if (typeof message.output !== "string" || Buffer.byteLength(message.output, "utf8") > RESULT_MAX_BYTES) throw Error();
            finish({ ok:true,value:JSON.parse(message.output) });
          } catch { finish({ ok:false,error:RESULT_LIMIT }); }
        }
        return;
      }
      if (message?.type !== "call" || !Number.isSafeInteger(message.id) || !METHODS.includes(message.method)
          || typeof message.args !== "string" || Buffer.byteLength(message.args, "utf8") > CODE_MAX_BYTES || ++calls > MAX_CALLS) {
        finish({ ok:false,error:"Код превысил лимит вызовов SDK или передал недопустимые аргументы." });
        return;
      }
      const { id, method } = message;
      ++outstanding;
      void (async () => {
        let reply;
        try {
          const args = JSON.parse(message.args);
          if (!Array.isArray(args) || args.length > 2) throw new PublicError("Сверьте аргументы через code_search.");
          if ((method === "draw" || method === "generate" || method === "edit") &&
              (typeof args[0] !== "string" || !args[0].trim() || args[0].length > 2000))
            throw new PublicError("Укажите текст запроса от 1 до 2000 символов.");
          const output = JSON.stringify((await api[method](...args)) ?? null);
          if (Buffer.byteLength(output, "utf8") > RESULT_MAX_BYTES) throw new PublicError(RESULT_LIMIT);
          reply = { type:"reply", id, output };
        } catch (error) {
          reply = { type:"reply", id, error:error instanceof PublicError ? error.message : SERVICE_ERROR };
        } finally { --outstanding; }
        send(reply);
      })();
    });
    if (signal?.aborted) abort();
    else send({ type:"start", code });
  });
}

export const MANIFEST = `Code Mode выполняет тело async-функции с SDK $.image. Лимит кода 8 КиБ UTF-8, результата 64 КиБ UTF-8.
  await $.image.draw(prompt, {quality, preset, width, height, seed, variants, request_key, include_vision}) — создать, дождаться и получить результат. Успех: {id,state:"completed",enkiImages:1,status:"completed",images:[{name,url,width,height}]}. Отказ или отмена возвращают состояние задания. При истечении ожидания возвращается {id,state:"pending",progress} с объяснением по замерам сервиса: задание не отменяется, проверьте его через status и get. Для долгой best-генерации сначала используйте generate, затем отдельные status и get.
  await $.image.generate(prompt, {quality, preset, width, height, seed, variants, request_key}) — как и draw, вместо размеров принимает preset: draft (512), detail (1024), hd (1536×1024, fast, один кадр), icon или sprite (512). Для PNG с альфой начните описание с «@cutout »; для отделения готового объекта без перерисовки — edit('@isolate',{source:'latest'}). Лента движения — в «Студии PNG» — создать задание. await $.image.edit(instruction, {source,strength,quality,width,height,seed,variants,request_key}) — создать правку. strength 0…1 смешивает готовую правку с исходником: 1 (или без него) — полная правка, 0.2 оставляет почти весь исходник, середина — полутень; измерено на движке. Оба возвращают {id,state}. source: "latest" или "attachment:N".
  await $.image.pose({source:'latest'}) — MoveNet через Hub, уменьшенный RGB 192×192. 17 точек на одиночном RGBA персонаже. clean:false отключает очистку цветной каймы в pose и animate. animate({pose:true}) применяет надёжную позу. joints:{leftKnee:[x,y]} уточняет координаты в исходных пикселях. restore:true — зеркальное заполнение малых прозрачных разрывов парной конечности, не реконструкция всего тела.
  await $.image.animate({source:'latest',motions:['idle','walk','run','jump','fall','land'],size:96,frames:8,fps:12}) — локальные PNG-ленты из одного прозрачного персонажа с раздельными ногами и руками у боков. source также attachment:1–4 (RGBA PNG). Не рисуй лист поз. view: 'front' (по умолчанию) или 'side' для бега вправо. Высоты shoulder,hip и центр между ног split — доли силуэта. near:'left'|'right' (ближняя сторона исходника), armWidth:0…0.28 (ширина полосы руки; 0 закрепляет её у корпуса). При перекрытии ног нужны подтверждённые hip и split. 4–12 кадров, 32–256 px, ширина ≤2048. Два комплекта на сообщение, latest остаётся эталоном. Проверка чужой горизонтальной ленты: await $.image.audit({source:'attachment:1',frames:8,loop:true}).
  await $.image.status(job, waitSeconds) — состояние с progress.phase, progress.step, progress.steps, progress.percent, progress.eta_seconds и progress.preview, когда их сообщает сервис. waitSeconds: 0–20. await $.image.get(job, includeVision) — сохранить PNG и вернуть ссылки. Без флага Vision получает первый PNG текущего задания для сверки с запросом; false отключает просмотр. При явной ошибке допустима одна правка: для draw/edit/generate укажите correction_reason (до 240 символов по-русски: что не так и что меняете). Вкусовые сомнения — не повод повторять. await $.image.cancel(job) — отменить. await $.image.inputs() — доступные исходники.
  job — id строкой или объект {id}, {job_id} или {jobId}. Явно ожидайте каждый вызов SDK и возвращайте только JSON-совместимое значение.`;
