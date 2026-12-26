import type { SdkAssistantMessage, SdkEvent } from "../sdk/adapter.ts";
import {summaryError} from '../sdk/summary-recovery.ts';

export interface RunOutcome {
  commandId: string | null; state: "completed" | "failed" | "cancelled"; error: string | null;
  /** Why: "answered" | "handled" (no model turn) | "length" | "no_answer" | "terminated" | "error" | "aborted" | "refused". */
  reason?: "answered" | "handled" | "length" | "no_answer" | "terminated" | "error" | "aborted" | "refused" | "stopped" | "goal_incomplete" | "goal_waiting" | "verification";
}

/**
 * What THIS invocation actually produced, observed from its own SDK events.
 * Never derived from session state: the SDK removes a truncated assistant
 * before auto-compaction, and handled input/slash commands add no turn, so the
 * last stored assistant may belong to an OLDER command.
 */
export interface RunFacts {
  /** The last assistant message_end of this run (after any SDK retry/compaction). */
  last?: SdkAssistantMessage;
  /** Some assistant of this run had text or a tool call. */
  produced: boolean;
  /** Last auto-compaction result of this run, if one ran. */
  compaction: { ok: boolean; error: string | null } | null;
  /** The SDK's retry budget was exhausted. */
  retryError: string | null;
}

function hasContent(message: SdkAssistantMessage): boolean {
  return (message.content ?? []).some((block) => block.type === "toolCall" || (block.type === "text" && !!block.text?.trim()));
}

/** Observe one SDK event into the run's facts (no-op for other events). */
export function observeRun(facts: RunFacts, event: SdkEvent): void {
  if (event.type === "message_end" && (event.message as { role?: string }).role === "assistant") {
    const message = event.message as SdkAssistantMessage;
    facts.last = message;
    facts.produced ||= hasContent(message);
  } else if (event.type === "compaction_end") {
    facts.compaction = { ok: !event.aborted && !!event.result, error: event.errorMessage ? summaryError(event.errorMessage).slice(0, 500) : null };
  } else if (event.type === "auto_retry_end" && !event.success) {
    facts.retryError = event.finalError ?? "Повторные попытки исчерпаны.";
  }
}

export const OUTPUT_LIMIT_TEXT = "Достигнут лимит одного ответа модели. Работа остановлена. Перед продолжением проверьте результат последней операции. Большие изменения выполняйте по частям.";

/** A reasoning-only (or empty) stop leaves the chat without an answer. Ask once
 * more in the SAME run instead of reporting a broken turn.
 * Never for a user stop, a provider error or a length stop. */
export function needsContinuation(facts: RunFacts, stopped: boolean): boolean {
  if (stopped) return false;
  const last = facts.last;
  return !!last && last.stopReason === "stop" && !hasContent(last);
}

/** One automatic continuation prompt; bounded by needsContinuation + a marker. */
export const CONTINUE_AFTER_EMPTY = "Продолжи работу: предыдущий шаг закончился без текста ответа и без вызова инструмента. Дай итоговый ответ пользователю либо следующий вызов инструмента; не повторяй уже выполненные действия.";
export const CLOSED_RUN_TEXT = "Ход прерван закрытием чата в Enki (выход, перезагрузка или удаление). Результат незавершённых действий может быть неизвестен; повтора не было.";

/**
 * The supported outcome of one accepted, non-stopped run. Delivery is not
 * success: an unrecovered length stop, a run that ended with no current
 * answer, or a turn ended by tools before any final answer is `failed` with an
 * honest reason. An empty final turn gets exactly one automatic continuation in
 * the same run before it is reported (the last text now says so).
 * A run in which the SDK never started a model turn (handled input or slash
 * command) completes as handled, independent of any older assistant.
 */
export function runOutcome(commandId: string, facts: RunFacts, modelStarted: boolean): RunOutcome {
  const last = facts.last;
  if (!modelStarted && !last) return { commandId, state: "completed", error: null, reason: "handled" };
  if (last?.stopReason === "aborted") return { commandId, state: "cancelled", error: "Ответ остановлен.", reason: "aborted" };
  if (last?.stopReason === "error") return { commandId, state: "failed", error: last.errorMessage || facts.retryError || "Модель завершила ответ ошибкой.", reason: "error" };
  if (last?.stopReason === "length") {
    const recovery = facts.compaction && !facts.compaction.ok && facts.compaction.error ? ` Сжатие: ${facts.compaction.error}` : "";
    return { commandId, state: "failed", error: `${OUTPUT_LIMIT_TEXT}${recovery}`, reason: "length" };
  }
  if (!last || !facts.produced || (last.stopReason === "stop" && !hasContent(last))) {
    const recovery = facts.compaction && !facts.compaction.ok ? ` Восстановление сжатием не удалось${facts.compaction.error ? `: ${facts.compaction.error}` : ""}.` : "";
    return { commandId, state: "failed", error: `Модель не дала ответа в этом запросе даже после автоматического продолжения.${recovery} История сохранена; повторите запрос сами, если нужно.`, reason: "no_answer" };
  }
  if (last.stopReason === "toolUse")
    return { commandId, state: "failed", error: "Ход завершился на вызове инструментов без итогового ответа (выполнение остановлено политикой инструментов). Повтора не было.", reason: "terminated" };
  return { commandId, state: "completed", error: null, reason: "answered" };
}
