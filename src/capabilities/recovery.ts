/** Only the bridge's discovery failure, never a failed/uncertain tool action. */
export function isMcpStartupNotice(text: string): boolean {
  return text.endsWith("Действия сервиса при подключении не запускались.")
    && text.includes("Не удалось подключиться к сервису MCP.");
}

/** Паузы между автоматическими попытками подключения инструментов. */
const RETRY_WAITS = [30_000, 120_000];

/** Ограниченный автоповтор неудачного подключения инструментов: три попытки
 * с паузами. Успешное подключение снимает счётчик; когда попытки кончились,
 * карточка остаётся и ждёт действия владельца. Одна-единственная попытка
 * превращала кратковременный сбой сети в вечную карточку во всех открытых сессиях. */
export class McpRecoveryBudget {
  private attempts = new Map<string, { count: number; nextAt: number }>();

  hasAttempted(key: string): boolean { return this.attempts.has(key); }

  /** Сколько ждать следующей автоматической попытки: 0 — прямо сейчас,
   * Infinity — попыток больше нет. */
  waitMs(key: string, now: number = Date.now()): number {
    const entry = this.attempts.get(key);
    if (!entry) return 0;
    if (entry.count > RETRY_WAITS.length) return Infinity;
    return Math.max(0, entry.nextAt - now);
  }

  claim(key: string, now: number = Date.now()): boolean {
    const entry = this.attempts.get(key);
    if (!entry) {
      this.attempts.set(key, { count: 1, nextAt: now + RETRY_WAITS[0] });
      while (this.attempts.size > 256) this.attempts.delete(this.attempts.keys().next().value!);
      return true;
    }
    if (entry.count > RETRY_WAITS.length || now < entry.nextAt) return false;
    entry.count += 1;
    entry.nextAt = now + (RETRY_WAITS[entry.count - 1] ?? 0);
    return true;
  }

  connected(key: string): void { this.attempts.delete(key); }
}
