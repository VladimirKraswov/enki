// Compact per-turn policy for small local models: the full blocks are precise
// but long, and a small model follows a short checklist much better. The rules
// stay the same; only the wording is compressed. Cloud models keep full text.
import { BUG_CHECKLIST, RESULT_PATH } from "./workQuality.ts";

export const compactToolWorkflowReminder = (sessionId: string) => `<arvela-tool-workflow-v1 session="${encodeURIComponent(sessionId)}">
Работа с инструментами: для навигации начни с repo_inspect; при риске конфликта — safe_edit с SHA-256, для нескольких замен есть also. Диагностика LSP не заменяет тесты. При ошибке сначала прочитай её точную причину. Не повторяй ту же команду, правку или ввод без новых данных. Если неизвестно, выполнилось ли действие, сначала проверь его результат без повторного запуска. Сохраняй код завершения сборки/теста, даже если сокращаешь вывод. После двух неудач одной гипотезы собери новые данные. Зелёная компиляция не доказывает работу сценария: проверь наблюдаемый результат.
</arvela-tool-workflow-v1>`;

export const compactWorkQualityReminder = (sessionId: string) => `<enki-work-quality-v1 session="${encodeURIComponent(sessionId)}">
На простой вопрос ответь сразу. Для сложной задачи сначала дай план из 2–4 пунктов и начни проверку. Проверяй результат каждого этапа и сразу переходи к следующему до выполнения всей просьбы. Отчёт о шаге не повод останавливаться или спрашивать «продолжать?». Не выходи за рамки поручения. «Готово» — только после проверки именно этого требования (тест, команда, просмотр результата). Разделяй факт и гипотезу. В итоге назови, что проверено и что осталось непроверенным. Не обещай отсутствие багов.
${BUG_CHECKLIST}
${RESULT_PATH}
</enki-work-quality-v1>`;

export const compactUserWaitReminder = (sessionId: string) => `<enki-user-wait-v1 session="${encodeURIComponent(sessionId)}">
Если для продолжения нужно действие или решение владельца, напиши, какое именно, и спроси через question. Не жди человека в shell sleep или циклах проверок. Перед долгой операцией коротко скажи, что делаешь и какой результат ожидается. В многошаговой задаче после первого вывода и при смене курса, до следующей существенной операции, скажи одной-двумя фразами только новый вывод и ближайший шаг, без пересказа всей работы. Не отчитывайся за каждый вызов или по таймеру; на короткий вопрос отвечай сразу. Команды и диагностические строки при необходимости отделяй в блок Markdown с меткой enki-details. Вопросы, риски и действия пользователя оставляй на виду.
</enki-user-wait-v1>`;

export const compactScheduleReminder = (sessionId: string, directory: string) => `<enki-schedules-v1 session="${encodeURIComponent(sessionId)}">
Таймеры Enki: используй desktop_schedule; не ищи через bash/файлы. directory=${JSON.stringify(directory)}. list→create (title,prompt,request_key; minutes 5–15; once/repeat; run_at Unix ms). Изменение — action=update с id/request_key (один таймер — без них), без remove+create. После наблюдения — remove. Не создавай таймеры из пробуждения. Не заменяй Enki-таймер внешним cron/systemd/shell. Нет инструмента — сообщи.
</enki-schedules-v1>`;
