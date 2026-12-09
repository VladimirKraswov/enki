import type { SdkAssistantMessage, SdkExtension } from '../sdk/adapter.ts';

export const GOAL_STEPS = 6;
const GOAL_BUDGET_MINUTES = 60;
export const GOAL_BUDGET_MS = GOAL_BUDGET_MINUTES * 60_000;
const PREFIX = /^(?:\/finish[ \t]+|(?:доведи(?: задачу)? до конца|включи режим «?до конца»?)[ \t]*[:\n][ \t]*)/iu;
export const goalRequested = (text: string) => PREFIX.test(text.trimStart()) && !!text.trimStart().replace(PREFIX, '').trim();

export const GOAL_INSTRUCTIONS = `Режим «До конца» включён пользователем для текущего поручения. В начале наметь 2–8 проверяемых этапов и приступи сразу. Сохраняй формулировки этапов, отмечай только подтверждённое. В конце каждой попытки оставляй видимый актуальный чек-лист: строки «- [ ] этап — подтверждённый промежуточный результат» или «- [x] этап — проверка/результат», затем отдельную последнюю строку: «Итог: продолжить», «Итог: готово» или «Итог: нужен человек». «Готово» только когда все этапы закрыты и результат проверен; «нужен человек» только если без решения, доступа или подтверждения владельца нельзя двигаться дальше. При блокировке назови её и задай конкретный вопрос. Если внешняя операция уже запущена, проверяй именно её и, когда доступно, используй ограниченное ожидание её результата; не запускай дубликат. Не выдавай ожидание, время или проценты сами по себе за новый подтверждённый результат. Не повторяй выполненное, не обходи права и не расширяй задачу.`;

interface GoalReport { state: 'continue' | 'done' | 'blocked'; plan: string; tasks: string[]; }
export function readGoalReport(message: SdkAssistantMessage): GoalReport {
  const text = message.content.filter(block => block.type === 'text').map(block => block.text).join('\n').trim();
  const tail = text.split('\n').at(-1)?.trim()?.toLowerCase();
  if (tail === 'итог: нужен человек') return { state: 'blocked', plan: '', tasks: [] };
  const rows = [...text.matchAll(/^[ \t]*- \[([ xX])\][ \t]+([^\n]+)$/gm)].slice(0, 9);
  const tasks = rows.map(([, , task]) => task.split(' — ', 1)[0].trim().toLowerCase().slice(0, 200));
  const validPlan = tasks.length >= 2 && tasks.length <= 8 && new Set(tasks).size === tasks.length;
  // Identity stays stable for completion; intermediate evidence is separate.
  const plan = validPlan ? tasks.map((task, i) => {
    const [, mark, row] = rows[i];
    const evidence = row.split(' — ').slice(1).join(' — ').trim().toLowerCase().replace(/\s+/g, ' ').slice(0, 220);
    return `${mark.toLowerCase()}:${task}:${evidence}`;
  }).sort().join('\n') : '';
  const checked = validPlan && rows.every(([, mark, task]) => mark.toLowerCase() === 'x' && / — \S/.test(task));
  return { state: tail === 'итог: готово' && checked ? 'done' : 'continue', plan, tasks: validPlan ? tasks : [] };
}

export class FinishGoal {
  private count = 0;
  private lastPlan: string | undefined;
  private originalTasks?: string[];
  private repeats = 0;
  error: string | null = null;
  constructor(private readonly started = Date.now()) {}
  next(message: SdkAssistantMessage, now = Date.now()): number | null {
    if (message.stopReason !== 'stop') return null;
    const {state, plan, tasks} = readGoalReport(message);
    if (tasks.length) this.originalTasks ??= tasks;
    if (state === 'done' && this.originalTasks?.every(task => tasks.includes(task))) return null;
    if (state === 'blocked') { this.error = 'Цель не закрыта: агенту нужно решение пользователя. См. последний ответ.'; return null; }
    this.repeats = this.lastPlan === plan ? this.repeats + 1 : 0;
    this.lastPlan = plan;
    if (this.count >= GOAL_STEPS || now - this.started >= GOAL_BUDGET_MS || this.repeats >= 2) {
      const reason = this.repeats >= 2 ? 'план не продвинулся за две попытки'
        : now - this.started >= GOAL_BUDGET_MS ? `достигнут лимит времени (${GOAL_BUDGET_MINUTES} мин.)`
        : `достигнут лимит автопродолжений (${GOAL_STEPS})`;
      this.error = `Цель не закрыта: ${reason}. См. последний ответ.`;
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
      if (step === null) return;
      progress(step);
      return { continue: true, entries: [...event.entries, { type: 'custom_message', customType: 'enki.finish-goal', display: false,
        content: `Продолжение цели (${step}/${GOAL_STEPS}): выполни следующий незакрытый этап, не повторяя завершённые действия. Проверь результат и обнови видимый чек-лист с итогом. Если без пользователя продолжить нельзя, назови причину и остановись.` }] };
    });
  } };
}
