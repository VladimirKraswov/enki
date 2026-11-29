// Code Mode core: a two-tool surface for in-house capabilities.
//
// The model writes a short JavaScript function body; this module runs it in a
// `node:vm` sandbox that exposes a single `$` object (the capability SDK) and
// nothing else. The purpose is ergonomics — one deterministic call for the weak
// model instead of a multi-step tool dance — not a security boundary: the session
// already has a `bash` tool with full machine access, so a determined model can
// escape. We still bound time and output, and keep `process`/`require`/`eval` out
// of the sandbox to prevent accidental damage.
import vm from "node:vm";

export const CODE_MAX_BYTES = 8 * 1024;
export const CODE_TIMEOUT_MS = 60_000;
export const DRAW_TIMEOUT_MS = 5.5 * 60_000;
export const DRAW_BALANCED_MS = 12 * 60_000;
export const DRAW_BEST_MS = 40 * 60_000;
export const RESULT_MAX_BYTES = 64 * 1024;

/** JSON-safe only: the bridge must never leak host-realm objects/functions back
 * into the sandbox, or their `.constructor` becomes a host `Function` escape. */
export function jsonSafe(value) {
  if (value === undefined) return null;
  return JSON.parse(JSON.stringify(value));
}

const TERMINAL = ["completed", "failed", "cancelled"];
const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(new Error("Действие отменено"));
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => { clearTimeout(timer); reject(new Error("Действие отменено")); }, { once: true });
});

/**
 * Host-side image API over `run` (the createImages runner). `context` is the
 * session identity `{engine:'pi', sessionID}` injected by the runtime; it is
 * added to every image call so generate/edit/get/inputs work from any chat.
 */
export function makeImageApi(run, context, signal) {
  const call = (name, args) => run(name, { ...args, __enkiImageContext: context }, signal);
  /** The model may pass a job as a string id or as `{id, mode}` — accept both. */
  const jobId = (job) => (typeof job === "string" ? job : job?.job_id ?? job?.id ?? job?.jobId) || (() => { throw new Error("Нужен id задания (строка uuid или {id}/{job_id}/{jobId})"); })();
  const withoutVision = (value) => {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const copy = { ...value };
      delete copy.vision;
      return copy;
    }
    return value;
  };
  const key = (seed) => `cm-${Date.now()}-${seed ?? ""}`;
  const api = {
    async generate(prompt, opts = {}) {
      return call("generate_image", { prompt, request_key: opts.request_key ?? key("g"), ...opts });
    },
    async edit(instruction, opts = {}) {
      return call("edit_image", { prompt: instruction, source: opts.source ?? "latest", request_key: opts.request_key ?? key("e"), ...opts });
    },
    async status(job, waitSeconds = 20) {
      return call("image_status", { job_id: jobId(job), wait_seconds: waitSeconds });
    },
    async get(job, includeVision = false) {
      // Vision embeddings can blow past the result budget and hide the images the
      // model actually needs. Return the files; the vision view stays optional.
      const value = await call("get_images", { job_id: jobId(job), include_vision: includeVision });
      return withoutVision(value);
    },
    async cancel(job) {
      return call("cancel_image", { job_id: jobId(job) });
    },
    async inputs() {
      return call("image_inputs", {});
    },
    /** Generate, poll to a terminal state (bounded), then fetch the files. */
    async draw(prompt, opts = {}) {
      const job = await api.generate(prompt, opts);
      if (!job?.id) throw new Error("Сервис не вернул задание");
      // best is tens of minutes; a fast-style deadline aborted it as
      // "не завершилась вовремя" and orphaned the job id.
      const budget = opts.quality === "best" ? DRAW_BEST_MS : opts.quality === "balanced" ? DRAW_BALANCED_MS : DRAW_TIMEOUT_MS;
      const deadline = Date.now() + budget;
      let state;
      for (;;) {
        state = await api.status(job.id, 15);
        if (!state || TERMINAL.includes(state.state) || Date.now() >= deadline) break;
        await sleep(1000, signal);
      }
      if (!state || !TERMINAL.includes(state.state)) {
        throw new Error("Генерация не завершилась вовремя; проверьте image_status по заданию " + job.id);
      }
      return api.get(job.id, opts.include_vision === true);
    },
  };
  return api;
}

/** Build the sandbox `$` from a host api object; every method is created in the
 * sandbox realm so `.constructor` is not the host `Function`. */
function makeSdk(api, realm) {
  const factory = new vm.Script(
    "(bridge) => Object.freeze({ image: Object.freeze({ " +
    "  draw: (prompt, opts) => bridge('draw', prompt, opts ?? {}), " +
    "  generate: (prompt, opts) => bridge('generate', prompt, opts ?? {}), " +
    "  edit: (instruction, opts) => bridge('edit', instruction, opts ?? {}), " +
    "  status: (job, waitSeconds) => bridge('status', job, waitSeconds), " +
    "  get: (job, includeVision) => bridge('get', job, includeVision), " +
    "  cancel: (job) => bridge('cancel', job), " +
    "  inputs: () => bridge('inputs'), " +
    "}) })",
  );
  const bridge = (name, ...args) => Promise.resolve(api[name](...args)).then(jsonSafe);
  return factory.runInContext(realm, { timeout: 1000 })(bridge);
}

function createRealm() {
  const sandbox = Object.create(null);
  for (const key of ["Promise", "JSON", "Math", "Date", "Array", "Object", "Number", "String", "Boolean", "RegExp", "Error"]) {
    sandbox[key] = globalThis[key];
  }
  const deny = () => { throw new Error("Недоступно в Code Mode"); };
  for (const key of ["Function", "eval", "WebAssembly", "process", "require", "module", "Buffer", "fetch", "setTimeout", "setInterval"]) {
    Object.defineProperty(sandbox, key, { value: deny, enumerable: false });
  }
  sandbox.console = { log: () => {}, error: () => {}, warn: () => {} };
  return vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: false } });
}

/**
 * Run model code. The code is wrapped as `(async () => { <code> })()`; its return
 * value is JSON-serialized (or a caught error). Returns `{ok, value|error}`.
 */
export async function execute(code, run, context, signal) {
  if (typeof code !== "string") return { ok: false, error: "Код должен быть строкой" };
  const trimmed = code.trim();
  if (!trimmed) return { ok: false, error: "Пустой код" };
  if (Buffer.byteLength(trimmed, "utf8") > CODE_MAX_BYTES) return { ok: false, error: "Код слишком большой" };

  const api = makeImageApi(run, context, signal);
  const realm = createRealm();
  realm.$ = makeSdk(api, realm);

  let script;
  try {
    script = new vm.Script(`(async () => { ${trimmed} })()`, { filename: "codemode.js" });
  } catch (error) {
    return { ok: false, error: `Синтаксическая ошибка: ${error?.message ?? error}` };
  }

  try {
    const value = await script.runInContext(realm, { timeout: CODE_TIMEOUT_MS });
    const serialized = JSON.stringify(jsonSafe(value));
    if (serialized && Buffer.byteLength(serialized, "utf8") > RESULT_MAX_BYTES) {
      return { ok: false, error: "Результат слишком большой" };
    }
    return { ok: true, value: serialized ? JSON.parse(serialized) : null };
  } catch (error) {
    return { ok: false, error: error?.message || String(error) };
  }
}

export const MANIFEST = `Code Mode: вызывай ОДИН инструмент code_execute с коротким async-скриптом на JavaScript. Доступен только объект $.
  $.image.draw(prompt, {quality, width, height, seed, variants}) — нарисовать и дождаться готовых PNG (вернёт {status, images:[{name,url}]}). quality по умолчанию "fast" (~30 с); "balanced" ~1 мин; "best" — 40 шагов и несколько минут, выбирай только если пользователь явно согласился ждать.
  $.image.generate(prompt, opts) — создать задание без ожидания; $.image.status(job, waitSeconds); $.image.get(job, includeVision). job — строка uuid или {id} (режим ожидания задаётся полем mode, если сервис его вернул).
  $.image.edit(instruction, {source, strength, quality}) — отредактировать исходник (source='latest' или 'attachment:N'); сначала $.image.inputs(). edit возвращает задание сразу (как generate), а draw ждёт готовности сам: после edit опроси $.image.status(job), затем $.image.get(job).
  $.image.cancel(job); $.image.inputs().
  Возвращай из скрипта результат (объект/значение); изображения попадают в чат автоматически. Не обращайся к файловой системе, process или fetch.`;
