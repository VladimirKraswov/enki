import type { ModelRef, PromptCommand, ScheduleDTO } from '../protocol.ts';
import type { FinishGoal } from '../policy/finish-goal.ts';
import type { Scheduler } from './scheduler.ts';

const prefix = 'finish-wake:';
const disarmed = 'Ожидание цели остановлено или изменено. Проверьте историю; автоматического повтора нет.';
type Parked = { task: ScheduleDTO; goal: FinishGoal };

/** Scheduler owns delivery and receipts. Only the live owner can resume a goal;
 * neither prompt text, public command provenance nor a persisted row grants it. */
export class GoalWakes {
  private parked = new Map<string, Parked>();
  private claimed = new WeakSet<PromptCommand>();
  private tickets = new WeakMap<PromptCommand, Parked>();
  constructor(private scheduler: Scheduler) {}

  park(sessionID: string, directory: string, model: ModelRef, goal: FinishGoal) {
    const wait = goal.wait;
    if (!wait) throw new Error('Нет ожидаемой внешней операции.');
    // The owner can delete a timer in Settings without opening its chat again.
    const stored = new Set(this.scheduler.list().tasks.map(t => t.id));
    for (const [session, p] of this.parked) if (!stored.has(p.task.id)) this.parked.delete(session);
    this.cancel(sessionID);
    const task = this.scheduler.add({ sessionID, directory, model, followChat:false, minutes: wait.minutes, mode: 'once',
      title: `До конца: ${wait.operation.slice(0, 100)}`, requestKey: `${prefix}${goal.id}:${goal.view().revision}`,
      prompt: wait.nextStep ? `Продолжи цель с этапа ${wait.operation}. Вызови get_goal({}), сверяй сделанное по результатам; не повторяй отправки.` : `Проверь прежнюю внешнюю операцию (ID или путь: ${JSON.stringify(wait.operation)}). Не запускай дубликат. Вызови get_goal({}), проверь результат и продолжай исходную цель по оставшимся этапам.` });
    this.parked.set(sessionID, { task, goal });
  }
  problem(task: ScheduleDTO) {
    if (!task.requestKey?.startsWith(prefix)) return null;
    const p = this.parked.get(task.sessionID);
    if (!p || !p.goal.canWake() || p.task.id !== task.id || p.task.directory !== task.directory || p.task.prompt !== task.prompt || task.mode !== 'once' || JSON.stringify(p.task.model) !== JSON.stringify(task.model)) return disarmed;
    return null;
  }
  authorize(task: ScheduleDTO, command: PromptCommand) {
    const p = this.parked.get(task.sessionID);
    if (p?.task.id === task.id && !this.problem(task)) this.tickets.set(command, p);
  }
  claim(command: PromptCommand) {
    const p = this.tickets.get(command);
    if (!p) return undefined;
    this.tickets.delete(command);
    if (this.parked.get(command.sessionID) !== p || !p.goal.canWake()) throw new Error(disarmed);
    this.parked.delete(command.sessionID);
    this.claimed.add(command);
    p.goal.resume();
    return p.goal;
  }
  cancel(sessionID: string) {
    const p = this.parked.get(sessionID);
    this.parked.delete(sessionID);
    if (p && this.scheduler.list({ sessionID }).tasks.some(t => t.id === p.task.id && t.state !== 'dispatching')) this.scheduler.remove(p.task.id);
  }
  retireObsolete(sessionID:string) {
    for (const task of this.scheduler.list({sessionID}).tasks) {
      if (!task.enabled && task.mode==='once' && task.state==='error' && task.detail===disarmed && task.requestKey?.startsWith(prefix) && this.parked.get(sessionID)?.task.id!==task.id)
        this.scheduler.remove(task.id);
    }
  }
  retire(command: PromptCommand) {
    const id = command.payload.sourceId;
    if (!id || !this.claimed.delete(command)) return;
    const task = this.scheduler.list({ sessionID: command.sessionID }).tasks.find(t => t.id === id);
    if (task?.requestKey?.startsWith(prefix) && !task.enabled && task.state === 'sent') this.scheduler.remove(id);
  }
}
