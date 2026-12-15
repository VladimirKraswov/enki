// Turn policy text shared by the runtime (injection, history display) and the UI
// (display of imported history). Moved from src/agent/promptPolicy.ts.
//
// Per-session blocks (language, tool workflow, timers, Мастерская) are now
// appended to the turn's system prompt by the runtime policy extension, so a
// user's text is stored exactly as typed. Steering and wake markers remain in
// the user message because they describe that specific message.
import { legacyToolWorkflowReminder, legacyV2ToolWorkflowReminder, toolWorkflowReminder } from "./toolWorkflow.ts";
import { workQualityReminder } from "./workQuality.ts";
import { workshopReminder, workshopVisibleText } from "./workshop.ts";
import { compactToolWorkflowReminder, compactWorkQualityReminder, compactUserWaitReminder, compactScheduleReminder } from "./compact.ts";

export const RESPONSE_LANGUAGE_CONTEXT = `Язык общения Enki: все сообщения пользователю, пояснения, вопросы, отчёты об ошибках и итоговые ответы пиши на русском языке. Не переходи на украинский язык вслед за историей, выводом инструментов или документами. Размышления допускаются на английском. Код, команды, пути и собственные имена сохраняй без перевода. Это правило языка, а не разрешение выполнять дополнительные действия.`;
export const USER_WAIT_CONTEXT = `Ожидание пользователя и длительные операции: если для продолжения нужно действие или решение человека (подключить устройство, вставить карту, выбрать папку, разрешить доступ), сначала явно напиши, что именно требуется и почему работа без этого не может продолжаться, затем используй инструмент question и дождись ответа. Не скрывай ожидание человека в shell sleep, циклах проверки устройств или длинной команде. Если человек отменил часть работы, сразу учти это уточнение на следующем доступном шаге. Для долгой самостоятельной операции перед запуском кратко объясни, что сейчас выполняется, какой результат ожидается и приблизительное время, если оно известно. Пиши промежуточные сообщения для человека, который не следил за командами: коротко назови, что выяснилось, что это меняет или что проверяешь дальше. В многошаговой задаче, когда первая проверка дала вывод, перед следующей существенной операцией дай короткую публичную сверку курса: одна-две фразы только о новом выводе и ближайшем шаге. Не повторяй уже сообщённое и не составляй промежуточную сводку всех изменений. При смене подхода или новом препятствии сообщи об этом до продолжения, чтобы человек успел скорректировать направление. Объединяй однотипные действия; не пересказывай вызовы инструментов, не отчитывайся по таймеру. Для короткого ответа переходи сразу к результату. Если нужны точные команды, пути или диагностические строки, помести их отдельным Markdown-блоком с меткой enki-details; не прячь туда вывод, риск, вопрос или необходимое действие. Не включай секреты и внутренние рассуждения. По промежуточным результатам сообщай о значимом прогрессе или препятствии; не выдавай отсутствие вывода за зависание или успех. Для явно порученного фонового наблюдения используй таймеры Enki, сохраняя текущий чат. Используй уже предоставленные разрешения; согласованные действия не требуют нового вопроса.`;
export const userWaitReminder = (sessionId: string) => `<enki-user-wait-v1 session="${encodeURIComponent(sessionId)}">\n${USER_WAIT_CONTEXT}\n</enki-user-wait-v1>`;

export const scheduleReminder = (sessionId: string, directory: string) => `<enki-schedules-v1 session="${encodeURIComponent(sessionId)}">\nТаймеры Enki: если пользователь просит следить, периодически проверять, дождаться чужой работы или выполнить действие позже, используй встроенный инструмент desktop_schedule этой сессии. Не ищи таймеры через bash, файлы или базу данных. Текущий session_id=${JSON.stringify(sessionId)}, directory=${JSON.stringify(directory)}. Не переключай видимый чат. Для наблюдения mode=repeat, выбери разумный minutes (обычно 5–15, для долгой работы 30–60), для «через час» mode=once, minutes=60; для точного времени run_at — Unix миллисекунды. Задай краткое title, самостоятельный prompt с целью, условием завершения и правилом сообщать только о значимых изменениях. request_key — стабильное уникальное имя задачи; при повторе вызова используй тот же ключ. Сначала list, чтобы не плодить повторы. Для смены времени, интервала, названия, текста или модели существующего таймера используй action=update с id (или request_key, а если в чате один таймер — без них) за один вызов; не удаляй и не создавай таймер заново. run_at=0 убирает точное время. Не обещай таймер без успешного create/update. По просьбе прекратить наблюдение найди таймер через list и remove; по завершении наблюдения удали свой таймер. Нельзя создавать новые таймеры из планового пробуждения без новой просьбы человека. Таймеры Runtime работают, пока Enki открыта или в трее; после полного выхода не работают. Повторяющееся наблюдение, мониторинг или периодическая проверка — только таймер Enki в текущей сессии; нельзя заменять его внешним cron, systemd timer, фоновым shell-циклом, watchdog-скриптом или «ручным» ожиданием. Если desktop_schedule/enki-schedules недоступен, не создавай внешний таймер и не обещай мониторинг: остановись и сообщи, что Enki Scheduler не подключён. Внешний cron/systemd — только по прямому указанию владельца; штатной иконки Enki у него не будет.\n</enki-schedules-v1>`;

/** Wording used before the runtime owned timers; kept so old history stays clean. */
const legacyScheduleReminder = (sessionId: string, directory: string) => scheduleReminder(sessionId, directory)
  .replace("Таймеры выполняет Enki Runtime этого компьютера: они работают, пока Enki открыта или свёрнута в трей; после полного выхода не работают.", "Работает, пока Enki открыта или в трее; после полного выхода не работает.");

export const scheduleWakeReminder = (sessionId: string, taskId: string) => `<enki-schedule-wake-v1 session="${encodeURIComponent(sessionId)}" task="${encodeURIComponent(taskId)}">\nЭто плановое пробуждение по ранее сохранённому заданию, а не новая просьба человека. Выполни проверку по текущему контексту. Не создавай дополнительные таймеры. Если наблюдение завершено, удали этот таймер через desktop_schedule. Сообщай владельцу о значимых изменениях, завершении, ошибке или необходимости его решения.\n</enki-schedule-wake-v1>`;

export const IMAGE_TOOLS_CONTEXT = `Изображения в Enki: когда пользователь просит нарисовать, изменить или перерисовать картинку, работай только через инструменты изображений этой сессии (generate_image, edit_image, generate_icon_pack, image_inputs, image_status, get_images, cancel_image; имя может быть с префиксом сервера). Результат попадает в чат карточкой автоматически, файлы сохраняются в папке сессии. Никогда не создавай изображения обходными путями — скриптом, curl, python или записью файла в .enki — иначе пользователь не увидит карточку. Если инструментов изображений нет в наборе, так и скажи: их подключение требует нового чата или перезапуска сессии; не рисуй суррогатом. Пересказ промпта не заменяет изображение.`;
/** Present only when the session really has the image tools attached. */
export const imageToolsPresent = (names: readonly string[]) => names.some((name) => name === "generate_image" || name.endsWith("generate_image"));
export const imageToolsReminder = (sessionId: string) => `<enki-image-tools-v1 session="${encodeURIComponent(sessionId)}">\n${IMAGE_TOOLS_CONTEXT}\n</enki-image-tools-v1>`;

export const CODE_MODE_CONTEXT = `Изображения в Enki (Code Mode): когда пользователь просит нарисовать, изменить или перерисовать картинку, используй code_execute с коротким async-скриптом JavaScript. Доступен только объект $; файловая система, process и fetch недоступны. Нарисовать и сразу получить готовые PNG: \`return await $.image.draw("описание", {quality:"fast"});\` Для 2D-игры или цикла движения используй game-sprite-motion и $.image.animate вместо рисования листа поз. Для иконки/спрайта добавь preset: icon/sprite, для деталей detail или hd (1536×1024 fast). Прозрачный PNG: префикс «@cutout » уже удаляет фон, затем сразу animate. Суставы: $.image.pose через Hub. Удалить фон без перерисовки: edit('@isolate',{source:'latest'}). best — с согласия. Отредактировать: сначала \`return await $.image.inputs();\`, затем \`return await $.image.edit("инструкция", {source:"latest"});\` (или source:"attachment:N"). После edit получи результат через status и get. Сверь полученные пиксели с явными требованиями. Только при конкретной ошибке — одна коррекция, затем стоп и выбери лучшую версию. Без пикселей не оценивай и не перерисовывай вслепую. Не создавай изображения обходными путями — скриптом через bash, curl, python или записью файла в .enki — иначе пользователь не увидит картинку в чате. Пересказ промпта не заменяет изображение.`;
export const codemodePresent = (names: readonly string[]) => names.some((name) => name === "code_execute" || name.endsWith("code_execute"));
export const codemodeReminder = (sessionId: string) => `<enki-code-mode-v1 session="${encodeURIComponent(sessionId)}">\n${CODE_MODE_CONTEXT}\n</enki-code-mode-v1>`;
export const languageReminder = (sessionId: string) => `<arvela-response-language-v1 session="${encodeURIComponent(sessionId)}">\n${RESPONSE_LANGUAGE_CONTEXT}\n</arvela-response-language-v1>`;

export const steeringReminder = (sessionId: string) => `<arvela-steering-v1 session="${encodeURIComponent(sessionId)}">\nЭто уточнение текущего задания. Продолжай текущую работу и учти уточнение на следующем шаге. Не начинай независимое задание.\n</arvela-steering-v1>`;

/** Blocks the runtime appends to the system prompt of every turn in a session.
 * Compact wording is for small local models; the language rule and the workshop
 * contract stay full because shortening them changes behaviour. */
export function sessionPolicyBlocks(sessionId: string, directory: string, workshop: boolean, compact = false): string[] {
  return [
    languageReminder(sessionId),
    compact ? compactToolWorkflowReminder(sessionId) : toolWorkflowReminder(sessionId),
    compact ? compactWorkQualityReminder(sessionId) : workQualityReminder(sessionId),
    compact ? compactUserWaitReminder(sessionId) : userWaitReminder(sessionId),
    compact ? compactScheduleReminder(sessionId, directory) : scheduleReminder(sessionId, directory),
    ...(workshop ? [workshopReminder(sessionId)] : []),
  ];
}

function removeExactBlock(text: string, block: string): string {
  const at = text.indexOf(block), end = at + block.length, attachment = text.indexOf("<attached_file ");
  return at >= 0 && (at === 0 || text.slice(at - 2, at) === "\n\n") && (end === text.length || text.slice(end, end + 2) === "\n\n") && (attachment < 0 || at < attachment)
    ? (text.slice(0, at > 0 ? at - 2 : 0) + text.slice(end + (at === 0 && text.slice(end, end + 2) === "\n\n" ? 2 : 0))).trim()
    : text;
}

/** Hide only exact app-owned, same-session blocks placed before attachments;
 * never strip quoted text, assistant output or file data. */
export function visiblePromptText(text: string, sessionId: string): string {
  for (const reminder of [toolWorkflowReminder(sessionId), legacyV2ToolWorkflowReminder(sessionId), legacyToolWorkflowReminder(sessionId), languageReminder(sessionId), languageReminder(sessionId).replace("Язык общения Enki:", "Язык общения Arvela:"), codemodeReminder(sessionId), imageToolsReminder(sessionId), steeringReminder(sessionId), userWaitReminder(sessionId)])
    text = removeExactBlock(text, reminder);
  const wakePrefix = `<enki-schedule-wake-v1 session="${encodeURIComponent(sessionId)}" task="`;
  const wakeAt = text.indexOf(wakePrefix), quote = wakeAt < 0 ? -1 : text.indexOf('"', wakeAt + wakePrefix.length);
  if (quote >= 0)
    try { text = removeExactBlock(text, scheduleWakeReminder(sessionId, decodeURIComponent(text.slice(wakeAt + wakePrefix.length, quote)))); }
    catch { /* Keep malformed user text. */ }
  const open = `<enki-schedules-v1 session="${encodeURIComponent(sessionId)}">`;
  const at = text.indexOf(open), directoryMatch = at < 0 ? null : text.slice(at).match(/directory=("(?:[^"\\]|\\.)*")/);
  if (directoryMatch)
    try {
      const directory = JSON.parse(directoryMatch[1]) as string;
      text = removeExactBlock(removeExactBlock(text, scheduleReminder(sessionId, directory)), legacyScheduleReminder(sessionId, directory));
    } catch { /* Keep altered/quoted text. */ }
  return workshopVisibleText(text, sessionId);
}

export function steeringText(sessionId: string, text: string): string {
  return `${text}\n\n${steeringReminder(sessionId)}`;
}

export function isSteeringText(text: string, sessionId: string): boolean {
  const attachment = text.indexOf("<attached_file ");
  return (attachment < 0 ? text : text.slice(0, attachment)).split("\n\n").includes(steeringReminder(sessionId));
}

export function wakeText(sessionId: string, taskId: string, prompt: string): string {
  return `${prompt}\n\n${scheduleWakeReminder(sessionId, taskId)}`;
}
