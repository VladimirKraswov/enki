/** One automatic lesson from a confirmed failed outcome. Static causes only;
 * no raw provider payloads or user text are copied into a lesson. */
export function lessonFromOutcome(outcome: { state: string; reason?: string; error?: string | null }): string | null {
  if (outcome.state !== "failed") return null;
  switch (outcome.reason) {
    case "no_answer": return "После инструмента проверяй, что есть итоговый текст: пустой финал Enki продолжает один раз, но лучше отвечать сразу.";
    case "length": return "Не упирайся в лимит длины: дели работу на меньшие шаги и давай промежуточный итог.";
    case "terminated": return "Не завершай ход на вызове инструмента: после него нужен итоговый ответ пользователю.";
    case "error": return "При ошибке провайдера сначала проверь доступ и ключ, а не повторяй запрос вслепую.";
    default: return null;
  }
}
