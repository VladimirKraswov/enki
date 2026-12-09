import type { SdkAssistantMessage, SdkExtension } from '../sdk/adapter.ts';

export const GOAL_STEPS = 6;
const GOAL_BUDGET_MINUTES = 60;
export const GOAL_BUDGET_MS = GOAL_BUDGET_MINUTES * 60_000;
const PREFIX = /^(?:\/finish[ \t]+|(?:доведи(?: задачу)? до конца|включи режим «?до конца»?)[ \t]*[:\n][ \t]*)/iu;
export const goalRequested = (text: string) => PREFIX.test(text.trimStart()) && !!text.trimStart().replace(PREFIX, '').trim();

export const GOAL_INSTRUCTIONS = `Режим «До конца» включён пользователем для текущего поручения. В начале наметь 2–8 проверяемых этапов и приступи сразу. Сохраняй формулировки этапов, отмечай только подтверждённое. В конце каждой попытки оставляй видимый актуальный чек-лист: строки «- [ ] этап — подтверждённый промежуточный результат» или «- [x] этап — проверка/результат», затем отдельную последнюю строку: «Итог: продолжить», «Итог: готово» или «Итог: нужен человек». «Готово» только когда все этапы закрыты и результат проверен; «нужен человек» только если без решения, доступа или подтверждения владельца нельзя двигаться дальше. При блокировке назови её и задай конкретный вопрос. Если внешняя операция уже запущена, проверяй именно её и, когда доступно, используй ограниченное ожидание её результата; не запускай дубликат. Не выдавай ожидание, время или проценты сами по себе за новый подтверждённый результат. Не повторяй выполненное, не обходи права и не расширяй задачу.`;

interface GoalRow { key: string; id?: string; title: string; complete: boolean; evidence: string; }
interface GoalStep { id: string; key: string; title: string; complete: boolean; evidence: string; }
interface GoalReport { state: 'continue' | 'done' | 'blocked'; tasks: GoalRow[]; }
export function readGoalReport(message: SdkAssistantMessage): GoalReport {
  const text = message.content.filter(block => block.type === 'text').map(block => block.text).join('\n').trim();
  const tail = text.split('\n').at(-1)?.trim()?.toLowerCase();
  if (tail === 'итог: нужен человек') return { state: 'blocked', tasks: [] };
  const rows = [...text.matchAll(/^[ \t]*- \[([ xX])\][ \t]+([^\n]+)$/gm)].slice(0, 9);
  const tasks = rows.map(([, mark, row]) => {
    const prefix = /^\[(G[1-8])\][ \t]+/i.exec(row);
    const id = prefix?.[1];
    const body = prefix ? row.slice(prefix[0].length) : row;
    const [label, ...suffix] = body.split(' — ');
    const title = label.trim().slice(0, 200);
    const evidence = suffix.join(' — ').trim().replace(/\s+/g, ' ').slice(0, 220);
    return { id: id?.toUpperCase(), key: title.toLowerCase(), title, evidence, complete: mark.toLowerCase() === 'x' && !!evidence };
  });
  const valid = tasks.length >= 2 && tasks.length <= 8 && tasks.every(task => task.key)
    && new Set(tasks.map(task => task.id ?? task.key)).size === tasks.length;
  return { state: tail === 'итог: готово' && valid && tasks.every(task => task.complete) ? 'done' : 'continue', tasks: valid ? tasks : [] };
}

export class FinishGoal {
  private count = 0;
  private lastPlan: string | undefined;
  private steps: GoalStep[] = [];
  private readonly hubOperations = new Map<string, { scope: string; id: string; state: 'unconfirmed' | 'queued' | 'delivered' | 'done' | 'error' }>();
  reserveHubOperation(key: string, scope: string, id: string): string | undefined {
    const prior = this.hubOperations.get(key);
    if (prior) return prior.id;
    if (this.hubOperations.size >= 64) throw new Error('Лимит внешних операций цели. Проверьте результаты ранее отправленных команд.');
    if ([...this.hubOperations.values()].some(op => op.id === id && op.scope === scope)) throw new Error('ID команды Hub уже зарезервирован для другой операции этой цели.');
    this.hubOperations.set(key, { scope, id, state: 'unconfirmed' });
    return undefined;
  }
  observeHubOperation(scope: string, id: string, status: unknown) {
    if (status === null || typeof status !== 'object' || !('id' in status) || status.id !== id || !('state' in status)) return;
    const state = status.state;
    if (state !== 'queued' && state !== 'delivered' && state !== 'done' && state !== 'error') return;
    const op = [...this.hubOperations.values()].find(op => op.id === id && op.scope === scope);
    if (!op || op.state === 'done' || op.state === 'error' || (op.state === 'delivered' && state === 'queued')) return;
    op.state = state;
  }
  snapshot() { return this.steps.map(({ key: _key, ...step }) => step); }
  hubCommands() { return [...this.hubOperations.values()].map(({ id, state }) => ({ id, state })); }
  private repeats = 0;
  error: string | null = null;
  constructor(private readonly started = Date.now()) {}
  next(message: SdkAssistantMessage, now = Date.now()): number | null {
    if (message.stopReason !== 'stop') return null;
    const {state, tasks} = readGoalReport(message);
    if (state === 'blocked') { this.error = 'Цель не закрыта: агенту нужно решение пользователя. См. последний ответ.'; return null; }
    if (!this.steps.length && tasks.length && tasks.every(task => !task.id)) {
      this.steps = tasks.map((task, index) => ({ ...task, id: `G${index + 1}` }));
    }
    const matched = new Map<string, GoalRow>();
    for (const row of tasks) {
      const step = this.steps.find(step => row.id ? step.id === row.id && step.key === row.key : step.key === row.key);
      if (!step) continue;
      if (matched.has(step.id)) { matched.clear(); break; }
      matched.set(step.id, row);
    }
    for (const step of this.steps) {
      const row = matched.get(step.id);
      if (!row) continue;
      step.complete = row.complete;
      step.evidence = row.evidence;
    }
    const commands = this.hubCommands();
    const pending = commands.some(command => command.state !== 'done' && command.state !== 'error');
    if (state === 'done' && !pending && this.steps.length > 0 && this.steps.every(step => matched.get(step.id)?.complete)) return null;
    const plan = JSON.stringify([this.steps.map(step => [step.id, step.complete, step.evidence.toLowerCase()]), commands]);
    this.repeats = this.lastPlan === plan ? this.repeats + 1 : 0;
    this.lastPlan = plan;
    if (this.count >= GOAL_STEPS || now - this.started >= GOAL_BUDGET_MS || this.repeats >= 2) {
      const reason = this.repeats >= 2 ? 'план не продвинулся за две попытки'
        : now - this.started >= GOAL_BUDGET_MS ? `достигнут лимит времени (${GOAL_BUDGET_MINUTES} мин.)`
        : `достигнут лимит автопродолжений (${GOAL_STEPS})`;
      this.error = `Цель не закрыта: ${reason}.${pending ? ' Команды Hub ещё не подтверждены; проверьте исходные ID.' : ''} См. последний ответ.`;
      return null;
    }
    return ++this.count;
  }
}

export function finishGoalExtension(current: () => { goal: FinishGoal; last?: SdkAssistantMessage } | undefined, progress: (step: number) => void): SdkExtension {
  return { name: 'enki-finish-goal', factory: pi => {
    pi.on('before_agent_start', event => {
      if (current()) return { systemPrompt: `${event.systemPrompt}\n\n${GOAL_INSTRUCTIONS}` };
    });
    pi.on('agent_before_settle', event => {
      const active = current();
      if (!active?.last || event.outcome !== 'completed' || event.continue) return;
      const step = active.goal.next(active.last);
      const entries = [...event.entries, { type: 'custom' as const, customType: 'enki.finish-goal.state',
        data: { schema: 1, steps: active.goal.snapshot(), hub: active.goal.hubCommands(), continuation: step, error: active.goal.error } }];
      if (step === null) return { entries };
      progress(step);
      return { continue: true, entries: [...entries, { type: 'custom_message', customType: 'enki.finish-goal', display: false,
        content: `Продолжение цели (${step}/${GOAL_STEPS}): выполни следующий незакрытый этап, не повторяя завершённые действия. Если внешняя работа запущена, используй её прежний ID и только проверку/ожидание. Проверь результат и обнови видимый чек-лист с итогом. Если без пользователя продолжить нельзя, назови причину и остановись. Зафиксированные этапы Runtime (заголовок неизменен, ID можно указать перед ним): ${JSON.stringify(active.goal.snapshot())}. Квитанции Hub (done — завершение команды на устройстве, не проверка конечного результата): ${JSON.stringify(active.goal.hubCommands())}` }] };
    });
  } };
}
