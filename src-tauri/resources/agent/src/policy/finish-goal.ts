import { WORK_REMINDER, type WorkProgress } from './work-progress.ts';
import { createHash, randomUUID } from 'node:crypto';
import { Type, type Static } from 'typebox';
import { restrictPayload } from './precision.ts';
import type { SdkAssistantMessage, SdkExtension, SdkExtensionApi } from '../sdk/adapter.ts';

export const GOAL_STEPS = 6;
const ACTIVE_LIMIT = 3 * GOAL_STEPS;
export const goalLimit = (step: number) => step > GOAL_STEPS ? ACTIVE_LIMIT : GOAL_STEPS;
const GOAL_BUDGET_MINUTES = 60;
export const GOAL_BUDGET_MS = GOAL_BUDGET_MINUTES * 60_000;
const PREFIX = /^(?:\/finish[ \t]+|(?:доведи(?: задачу)? до конца|включи режим «?до конца»?)[ \t]*[:\n][ \t]*)/iu;
export const goalObjective = (text: string) => PREFIX.test(text.trimStart()) ? text.trimStart().replace(PREFIX, '').trim() : '';
export const goalRequested = (text: string) => !!goalObjective(text);

export const GOAL_INSTRUCTIONS = `Режим «До конца» включён пользователем для текущего поручения. Задача не обязана помещаться в одно окно контекста или один ответ. При включённом автосжатии Runtime освобождает контекст между шагами и продолжает тот же ход; сохраняй цель, ограничения, проверенные результаты и ID незавершённых операций, затем работай дальше. Не сокращай объём поручения и не проси «продолжить» только из-за приближения окна: это не блокировка, требующая человека. Сжатие не является выполненным этапом и не разрешает повторять действия. Не включай отключённое владельцем сжатие и не скрывай его реальную ошибку или отмену. В начале наметь 2–8 проверяемых этапов и приступи сразу. Граница цели — поручение пользователя, не список возможных улучшений. Для «продолжай разработку» заверши ближайший незаконченный результат по контексту, проверь его и остановись. Не создавай этапы «следующий срез», новые функции или бесконечную полировку без прямой просьбы. Допустимы необходимые исправления и проверки в пределах поручения. Идеи на будущее можно предложить, но не выполнять. Закрыв последний этап, дай итог и остановись. Сохраняй формулировки этапов, отмечай только подтверждённое. Если нет инструментов цели, в конце каждой попытки оставляй видимый актуальный чек-лист: строки «- [ ] этап — подтверждённый промежуточный результат» или «- [x] этап — проверка/результат», затем отдельную последнюю строку: «Итог: продолжить», «Итог: готово» или «Итог: нужен человек». «Готово» только когда все этапы закрыты и результат проверен; «нужен человек» только если без решения, доступа или подтверждения владельца нельзя двигаться дальше. При блокировке назови её и задай конкретный вопрос. Если внешняя операция уже запущена, проверяй именно её и, когда доступно, используй ограниченное ожидание её результата; не запускай дубликат. Не выдавай ожидание, время или проценты сами по себе за новый подтверждённый результат. Не повторяй выполненное, не обходи права и не расширяй задачу.`;

interface GoalRow { key: string; id?: string; title: string; complete: boolean; evidence: string; }
interface GoalStep { id: string; key: string; title: string; complete: boolean; evidence: string; }
interface GoalReport { state: 'continue' | 'done' | 'blocked'; tasks: GoalRow[]; }
const GET_GOAL = 'get_goal';
const UPDATE_GOAL = 'update_goal';
const GOAL_TOOLS = [GET_GOAL, UPDATE_GOAL];
const OWNER = 'enki-finish-goal';
export function isGoalReportTool(pi: Pick<SdkExtensionApi, 'getAllTools'>, name: string) {
  if (!GOAL_TOOLS.includes(name)) return false;
  const owners = pi.getAllTools().filter(tool => tool.name === name);
  return owners.length === 1 && [OWNER, `<inline:${OWNER}>`].includes(owners[0].sourceInfo?.path);
}
const READ_PARAMS = Type.Object({}, { additionalProperties: false });
const UPDATE_PARAMS = Type.Object({
  goalId: Type.String({ minLength: 36, maxLength: 36, description: 'Точный ID из get_goal; не выдумывай и не подставляй нули' }),
  revision: Type.Integer({ minimum: 0, description: 'Точная ревизия из get_goal или последнего принятого update_goal' }),
  state: Type.Union([Type.Literal('continue'), Type.Literal('done'), Type.Literal('blocked')]),
  wait: Type.Optional(Type.Object({ operation: Type.String({ minLength: 1, maxLength: 220, description: 'ОПУСТИ для плана и локальных действий. Только ID или путь уже запущенной внешней операции из свежего результата со статусом running/pending, без секретов' }), minutes: Type.Integer({ minimum: 1, maximum: 60 }) }, { additionalProperties: false })),
  blocker: Type.Optional(Type.String({ minLength: 1, maxLength: 220 })),
  hypotheses: Type.Optional(Type.Array(Type.String({maxLength:180}),{maxItems:4,description:'Непроверенные гипотезы, не факты.'})),
  cancelled: Type.Optional(Type.Array(Type.String({pattern:'^G[1-8]$'}),{maxItems:8,description:'ID отменённых пользователем этапов после уточнения. Не выполнять.'})),
  steps: Type.Array(Type.Object({
    id: Type.Optional(Type.String({ pattern: '^G[1-8]$', description: 'В новом плане опусти id; для сохранённого этапа скопируй id из get_goal.' })),
    title: Type.String({ minLength: 1, maxLength: 200 }),
    complete: Type.Boolean(),
    evidence: Type.String({ maxLength: 220 }),
  }, { additionalProperties: false }), { maxItems: 8 }),
}, { additionalProperties: false });
type StructuredReport = Static<typeof UPDATE_PARAMS>;
const STRUCTURED_INSTRUCTIONS = 'Для чтения вызови get_goal({}); это единственная операция чтения. Зафиксируй конечный план до основных изменений: state=continue БЕЗ wait. Сразу после принятия плана вызови рабочий инструмент. План, git status, чтение, редактирование, запуск тестов и следующий этап — не причины ждать. Не создавай таймер для продолжения цели. Сохраняй точные ID и заголовки. После работы вызови update_goal с точными goalId и revision из результата, этапами и подтверждениями. Не вызывай update_goal для чтения. При устаревшей ревизии повтори только get_goal({}), не предыдущую запись. Для долгой внешней работы НЕ жди в bash, sleep или цикле. Только когда других доступных действий нет и инструмент подтвердил фоновое выполнение (ID и running/pending в одной строке результата), передай state=continue и wait:{operation:точный прежний ID или путь,minutes:интервал}. Для скорой готовности 1–5 минут, генерации 5–10, многочасовой загрузки 15–30; учитывай скорость и ETA, увеличивай интервал без изменений. Это одно штатное пробуждение Enki, не создавай второй таймер. На пробуждении сначала проверь тот же ID, файл, прогресс и ошибку. Если операция действительно прервана, восстанавливай только безопасно (например, загрузка с проверкой источника, диапазона и контрольной суммы); не повторяй неопределённую отправку. При успехе проверь артефакт и переходи к следующему этапу. Передавай все 2–8 этапов, включая завершённые. При continue без wait выполняй только открытый этап принятого плана. После закрытия всех этапов укажи done, не добавляй другие пункты ни в план, ни в чек-лист. Не останавливайся ради отчёта или просьбы «продолжить». Заверши ход кратко после done, blocked или принятого wait.';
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
  private identity = randomUUID();
  get id(){return this.identity;}
  private hypotheses:string[]=[];
  private cancelled=new Set<string>();
  private reporting = false;
  private amended = false;
  private closedPlan() {
    return this.steps.length > 0 && this.steps.every(s=>this.cancelled.has(s.id)||(s.complete && !!s.evidence.trim()));
  }
  // An SDK tool loop can issue more calls BEFORE agent_before_settle. Fence
  // both the provider's tool list and actual execution during finalization.
  reportOnly() { return this.reporting || !!this.wait || this.reportState==='blocked' || (!this.amended && this.closedPlan() && !this.hasPendingHub()); }
  allowedDuringReport() { return this.reporting ? [...GOAL_TOOLS] : []; }
  blocksTool(name:string){return this.reportOnly()&&!this.allowedDuringReport().includes(name);}
  closesPlan(input:unknown){
    const rows=(input as Partial<StructuredReport>)?.steps;
    return Array.isArray(rows)&&rows.length>=2&&rows.every(s=>s?.complete===true||this.cancelled.has(s?.id??''));
  }
  guidance() {
    if(this.reporting)return 'Не начинай новую работу. Восстанови только отчёт о поручении пользователя по уже полученным результатам. Если всё сделано, заверши с done. Если нет — укажи только действительно невыполненные требования пользователя. Не придумывай улучшения.';
    const open=this.steps.filter(s=>!s.complete&&!this.cancelled.has(s.id));
    if(!open.length)return 'Новых этапов нет. Проверь только уже отправленные команды Hub по исходным ID и отчитайся о результате. Не начинай другую работу.';
    return `Работай только над открытыми этапами ${open.map(s=>s.id).join(', ')}. Не добавляй новых целей. Выполненные этапы не повторяй.`;
  }
  amend(text:string){
    this.revision++;this.reporting=false;this.amended=true;
    for(const step of this.steps){
      if(!step.complete && new RegExp(`(?:^|[.!?;\\n]\\s*|^\\s*)(?:отмени|отменить|пропусти|не выполняй)\\s+(?:этап\\s+)?${step.id}(?![0-9])`,'iu').test(text))this.cancelled.add(step.id);
    }
    this.pending.clear();this.hypotheses=[];this.reportState=undefined;this.wait=undefined;this.blocker=undefined;
  }
  checkpoint(){return {...this.view(), started:this.started, structured:this.structured, operations:[...this.hubOperations]};}
  static restore(saved:ReturnType<FinishGoal['checkpoint']>){
    const goal=new FinishGoal(saved.started,saved.objective);
    goal.identity=saved.goalId;goal.revision=saved.revision+1;goal.structured=saved.structured;
    goal.steps=saved.steps.map(step=>({...step,key:step.title.toLowerCase()}));
    goal.wakes=saved.wakes;goal.burstStart=Date.now();goal.lastWait=saved.wait??saved.lastWait;
    goal.hypotheses=saved.hypotheses;goal.cancelled=new Set(saved.cancelled);
    for(const [key,value] of saved.operations)goal.hubOperations.set(key,value);
    return goal;
  }
  private revision = 0;
  private structured = false;
  private reportState: GoalReport['state'] | undefined;
  private blocker: string | undefined;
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
  // Only within this burst. Distinct work can defer a stall, never close a step or authorize a wake.
  private readonly work = new Set<string>();
  private previousWork = 0;
  observeWork(tool: string, input: unknown) {
    if (this.work.size >= 128 || !['repo_inspect', 'read', 'edit', 'safe_edit', 'write', 'bash', 'powershell'].includes(tool)) return;
    const data = JSON.stringify(input);
    if (data) this.work.add(createHash('sha256').update(tool).update(data).digest('hex'));
  }
  // Only volatile fingerprints from this burst. Never persist shell output in the goal.
  private readonly pending = new Set<string>();
  observeStatus(tool:string, output:string) {
    if(GOAL_TOOLS.includes(tool))return;
    this.pending.clear();
    if (tool !== 'bash' && tool !== 'powershell' && !tool.startsWith('mesh_')) return;
    for (const line of output.slice(-8192).split(/\r?\n/)) {
      if (!/\b(?:running|pending|queued|in_progress|downloading|processing)\b|выполняется|в очереди|загружается/iu.test(line)
          || /\b(?:not|failed|done|completed|cancelled|stopped|error)\b|не выполняется/iu.test(line)) continue;
      // Match identifiers, not arbitrary words, progress counters or status field names.
      const ids=line.matchAll(/(?:^|[\s"'=])([\p{L}\d_./\\-]{3,220})(?=$|[\s"',;])/gu);
      for (const [,token] of ids) {
        if (this.pending.size >= 128) return;
        if (/^(?:job[-_]|task[-_]|run[-_]|[a-f0-9]{16,}$)|[\d][\w.-]*[-_.][\w.-]+|\.service$|[/\\].+\.(?:part|partial|tmp)$/iu.test(token))
          this.pending.add(createHash('sha256').update(token).digest('hex'));
      }
    }
  }
  private canPark(operation:string) {
    const hub=this.hubCommands().find(c=>c.id===operation);
    if(hub)return hub.state==='queued'||hub.state==='delivered';
    return this.pending.has(createHash('sha256').update(operation).digest('hex'));
  }
  private repeats = 0;
  error: string | null = null;
  wait?: { operation: string; minutes: number; nextStep?: true };
  private wakes = 0;
  private lastWait?: { operation: string; minutes: number };
  private burstStart: number;
  constructor(private readonly started = Date.now(), readonly objective = '') { this.burstStart = started; }
  canWake(now = Date.now()) { return this.wakes < 96 && now - this.started < 24 * 60 * 60_000; }
  resume(now = Date.now()) {
    this.wakes++; this.lastWait = this.wait; this.wait = undefined; this.revision++; this.burstStart = now;
    this.count = 0; this.repeats = 0; this.lastPlan = undefined;
    this.work.clear(); this.previousWork = 0; this.pending.clear();
  }
  view() {
    return { goalId: this.id, revision: this.revision, objective: this.objective,
      steps: this.snapshot(), hypotheses:[...this.hypotheses],cancelled:[...this.cancelled], hub: this.hubCommands(), state: this.reportState ?? 'continue', blocker: this.blocker, wait: this.wait, lastWait: this.lastWait, wakes: this.wakes };
  }
  report(input: StructuredReport) {
    if (input.goalId !== this.id || input.revision !== this.revision) throw new Error('Цель или ревизия не совпадает. Для чтения вызови get_goal({}); не повторяй update_goal с этими значениями.');
    if(this.reportState==='done' && input.state==='continue' && !this.hasPendingHub())throw Error('План закрыт. Заверши ответ без новых действий.');
    const next = input.steps.map(row => {
      const title = row.title.trim();
      const evidence = row.evidence.trim().replace(/\s+/g, ' ');
      if (!title || (row.complete && !evidence)) throw new Error('У каждого закрытого этапа должна быть конкретная проверка или результат.');
      return { ...row, title, evidence, key: title.toLowerCase() };
    });
    const blocker = input.blocker?.trim();
    const cancelled=new Set(this.cancelled);
    for(const id of input.cancelled??[]){
      if(!this.cancelled.has(id))throw Error('Этап не отменён пользователем. Сначала проверьте get_goal.');
      cancelled.add(id);
    }
    if (input.state === 'blocked' && !blocker) throw new Error('Укажите, какое решение или действие нужно от пользователя.');
    if (input.state !== 'blocked' || next.length) {
      if (next.length < 2 || new Set(next.map(row => row.key)).size !== next.length) throw new Error('Укажите от 2 до 8 разных этапов.');
      if (this.steps.length > 0 && (next.length !== this.steps.length || this.steps.some(step => !next.some(row => row.id === step.id && row.title === step.title)))) {
        throw new Error('Передайте все существующие этапы с прежними ID и заголовками.');
      }
      if (!this.steps.length && next.some((row, i) => row.id !== undefined && row.id !== `G${i + 1}`)) throw new Error('Для нового плана опустите ID: Enki назначает G1, G2 и далее по порядку.');
    }
    if(next.some(row=>row.id&&cancelled.has(row.id)&&row.complete))throw Error('Отменённый этап нельзя выдать за выполненный.');
    if (input.state === 'done' && (next.some(row => !row.complete && !cancelled.has(row.id??'')) || this.hasPendingHub())) {
      throw new Error('Цель не закрыта: остались незавершённые этапы или неподтверждённые команды Hub.');
    }
    // A terminal report can carry a stale copy of the previous wait. It never authorizes a wake.
    const requested = input.state === 'continue' ? input.wait : undefined;
    const wait = requested && this.canPark(requested.operation.trim()) ? requested : undefined;
    if (wait && !wait.operation.trim()) throw new Error('Для ожидания нужен ID исходной операции или путь. Если ждать нечего, опустите wait.');
    if (wait && next.every(s => s.complete || cancelled.has(s.id??''))) throw new Error('Все этапы закрыты: проверьте результат и отправьте done без wait.');
    if (wait && !this.canWake(Date.now() + wait.minutes * 60_000)) throw new Error('Исчерпан бюджет ожидания (24 часа, 96 пробуждений).');
    this.wait = wait ? { ...wait, operation: wait.operation.trim() } : undefined;
    if (next.length) this.steps = next.map((row, i) => ({ ...row, id: row.id ?? `G${i + 1}` }));
    this.cancelled=cancelled;
    if(input.hypotheses)this.hypotheses=input.hypotheses;
    this.reporting=false;this.amended=false;
    this.reportState = input.state==='continue' && this.closedPlan() && !this.hasPendingHub() && !this.failedHub() ? 'done' : input.state;
    this.blocker = input.state === 'blocked' ? blocker : undefined;
    this.structured = true;
    this.revision++;
    this.pending.clear();
    const view=this.view();
    if(view.state!=='continue'||wait)return view;
    return {...view,nextAction:(requested?'Ожидание не принято: нет подтверждения фоновой операции. Таймер не создан. ':'')+
      'Продолжай сейчас: вызови рабочий инструмент для открытого этапа. Не повторяй отправки. '+this.guidance()};
  }
  private failedHub() { return this.hubCommands().some(command=>command.state==='error'); }
  private hasPendingHub() { return this.hubCommands().some(command => command.state !== 'done' && command.state !== 'error'); }
  private advance(now: number): number | null {
    const commands = this.hubCommands();
    const plan = JSON.stringify([this.steps.map(step => [step.id, step.complete, step.evidence.toLowerCase()]), commands]);
    const changed = this.lastPlan !== plan;
    const worked = this.previousWork < this.work.size;
    this.repeats = !changed && !worked ? this.repeats + 1 : 0;
    this.previousWork = this.work.size;
    this.lastPlan = plan;
    const open = this.steps.find(s => !s.complete&&!this.cancelled.has(s.id));
    // Beyond the normal budget each extra turn needs fresh work, not a rewritten report.
    const limit = worked && open && !this.hasPendingHub() ? ACTIVE_LIMIT : GOAL_STEPS;
    const burstEnded = this.count >= limit || now - this.burstStart >= GOAL_BUDGET_MS;
    if (burstEnded && this.structured && changed && open && this.canWake(now + 60_000)) {
      this.wait = { operation: open.id, minutes: 1, nextStep: true };
      this.revision++;
      return null;
    }
    if (burstEnded || this.repeats >= 2) {
      const reason = this.repeats >= 2 ? 'план не продвинулся за две попытки'
        : now - this.burstStart >= GOAL_BUDGET_MS ? `достигнут лимит времени (${GOAL_BUDGET_MINUTES} мин.)`
        : `достигнут лимит автопродолжений (${this.count})`;
      this.error = `Цель не закрыта: ${reason}.${this.hasPendingHub() ? ' Команды Hub ещё не подтверждены; проверьте исходные ID.' : ''} См. последний ответ.`;
      return null;
    }
    this.revision++;
    return ++this.count;
  }
  next(message: SdkAssistantMessage, now = Date.now()): number | null {
    if (this.error || message.stopReason !== 'stop') return null;
    if (this.structured) {
      if (this.wait) return null;
      if (this.reportState === 'blocked') { this.error = 'Цель не закрыта: агенту нужно решение пользователя. См. последний ответ.'; return null; }
      if (this.closedPlan() && !this.hasPendingHub()) {
        if(this.failedHub() && this.reportState!=='done'){this.error='Команда Hub завершилась ошибкой. Успех цели не подтверждён.';return null;}
        if(this.amended){this.error='После уточнения не получен обновлённый отчёт. Новые действия не запущены.';return null;}
        this.reportState='done';return null;
      }
      this.reportState = undefined;
      return this.advance(now);
    }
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
      if (!row || this.cancelled.has(step.id)) continue;
      step.complete = row.complete;
      step.evidence = row.evidence;
    }
    if(this.closedPlan() && !this.hasPendingHub()) {
      if(this.failedHub() && state!=='done')this.error='Команда Hub завершилась ошибкой. Успех цели не подтверждён.';
      else if(this.amended && !this.steps.every(s=>this.cancelled.has(s.id)||matched.get(s.id)?.complete))this.error='Нет полного отчёта после уточнения.';
      else this.reportState='done';
      return null;
    }
    if(!this.steps.length && !this.hasPendingHub()){
      if(this.reporting){this.error='Не получен проверяемый отчёт по исходной задаче. Новые действия не запущены.';return null;}
      this.reporting=true;
    }else this.reporting=false;
    return this.advance(now);
  }
}

export function finishGoalExtension(current: () => { goal: FinishGoal; last?: SdkAssistantMessage } | undefined, progress: (step: number) => void,
  ordinary?: () => { work: WorkProgress; last: SdkAssistantMessage; version?:number } | undefined): SdkExtension {
  return { name: OWNER, factory: pi => {
    const requireGoal = () => {
      const active = current();
      if (!active) throw new Error('Нет активной цели. Инструмент не запускает и не возобновляет задачи.');
      return active.goal;
    };
    const result = (view: ReturnType<FinishGoal['view']>) => ({
      content: [{ type: 'text' as const, text: JSON.stringify(view) }], details: view,
    });
    pi.registerTool({
      name: GET_GOAL, label: 'Прочитать цель', defaultActive: false,
      description: 'Прочитать текущую цель, этапы, ID и ревизию. Вызови get_goal({}) без параметров.',
      parameters: READ_PARAMS,
      async execute() { return result(requireGoal().view()); },
    });
    pi.registerTool({
      name: UPDATE_GOAL, label: 'Обновить цель', defaultActive: false,
      description: 'Записать подтверждённый прогресс текущей цели. Не для чтения: сначала вызови get_goal({}), затем передай точные ID и ревизию.',
      parameters: UPDATE_PARAMS,
      async execute(_id, report: StructuredReport) { return result(requireGoal().report(report)); },
    });
    const selectTools = (enabled: boolean) => {
      const owned = GOAL_TOOLS.filter(name => isGoalReportTool(pi, name));
      const active = pi.getActiveTools();
      const useTools = enabled && owned.length === GOAL_TOOLS.length;
      const next = [...new Set([...active.filter(name => !owned.includes(name)), ...(useTools ? owned : [])])];
      if (next.length !== active.length || next.some((name, i) => name !== active[i])) pi.setActiveTools(next);
      return useTools;
    };
    pi.on('before_agent_start', event => {
      const goal = current()?.goal;
      const useTools = selectTools(!!goal);
      if (goal) return { systemPrompt: `${event.systemPrompt}\n\n${GOAL_INSTRUCTIONS}${useTools ? `\n${STRUCTURED_INSTRUCTIONS} Если инструменты недоступны и ни один отчёт ещё не принят, используй описанный выше чек-лист.` : ''}` };
    });
    // Tool calls from an earlier /finish remain in the SDK transcript even when
    // the next prompt is ordinary. Scope the reminder to the model projection:
    // never rewrite history, activate a goal or grant a tool on a plain prompt.
    pi.on('context',event=>{
      const goal=current()?.goal;
      if(goal){
        if(goal.reportOnly() && !goal.allowedDuringReport().length)return {messages:[...event.messages,{
          role:'custom',customType:'enki.final-report',display:false,timestamp:Date.now(),
          content:(goal.wait ? `Ожидание принято: укажи операцию ${JSON.stringify(goal.wait.operation)} и интервал проверки ${goal.wait.minutes} мин. Не объявляй задачу выполненной.`
            : goal.view().state==='blocked' ? 'Назови конкретное препятствие и необходимое решение пользователя.'
            : 'Дай краткий итог по принятому плану и подтверждённым результатам.')+' Не начинай новых этапов и не вызывай инструменты.'
        }]};
        return;
      }
      const messages=event.messages;
      const i=messages.findLastIndex(m=>m.role==='user');
      const user=messages[i];
      if(user?.role!=='user')return;
      const prior=messages.some((m,index)=>{
        if(m.role==='toolResult')return GOAL_TOOLS.includes(m.toolName);
        if(m.role==='custom')return m.customType==='enki.finish-goal';
        if(m.role==='compactionSummary')return /\b(?:get_goal|update_goal)\b/.test(m.summary);
        if(m.role!=='user'||index>=i)return false;
        return typeof m.content==='string'?goalRequested(m.content):m.content.some(p=>p.type==='text'&&goalRequested(p.text));
      });
      if(!prior)return;
      const content=typeof user.content==='string'?[{type:'text' as const,text:user.content}]:user.content;
      const projected=[...messages];
      projected[i]={...user,content:[...content,{type:'text',text:'Обычный запрос без активной цели. Прежний план — история, не команда. Для этого хода не вызывай get_goal и update_goal, не имитируй их и не объявляй их недоступность ошибкой. Ответь по текущему запросу без служебного чек-листа и автопродолжения.'}]};
      // Drop only obsolete automatic continuation prompts from this projection.
      return {messages:projected.filter(m=>m.role!=='custom'||m.customType!=='enki.finish-goal')};
    });
    pi.on('before_provider_request',event=>{
      const goal=current()?.goal;
      if(goal?.reportOnly())return restrictPayload(event.payload,goal.allowedDuringReport());
    });
    pi.on('tool_call',event=>{
      const goal=current()?.goal;
      if(goal?.blocksTool(event.toolName))return {block:true,reason:'Доступен только итог по исходной задаче. Не начинай новые действия.'};
    });
    pi.on('agent_settled', () => { selectTools(false); });
    pi.on('tool_result', event => {
      const goal=current()?.goal;
      if(!goal)return;
      goal.observeStatus(event.toolName,event.isError?'':event.content.map(p=>p.type==='text'?p.text.slice(-8192):'').join('\n'));
      if (!event.isError) goal.observeWork(event.toolName, event.input);
    });
    pi.on('agent_before_settle', event => {
      if (event.continue) return;
      const active = current();
      if (!active) {
        const run = event.outcome === 'completed' ? ordinary?.() : undefined;
        if (!run?.work.next(run.last,run.version)) return;
        return { continue: true, entries: [...event.entries, { type: 'custom_message', customType: 'enki.work-progress', display: false, content: WORK_REMINDER }] };
      }
      const step = active.last && event.outcome === 'completed' ? active.goal.next(active.last) : null;
      const entries = [...event.entries, { type: 'custom' as const, customType: 'enki.finish-goal.state',
        data: { schema: 2, ...active.goal.view(), outcome: event.outcome, continuation: step, error: active.goal.error } }];
      if (step === null) return { entries };
      progress(step);
      return { continue: true, entries: [...entries, { type: 'custom_message', customType: 'enki.finish-goal', display: false,
        content: `Продолжение цели (${step}/${goalLimit(step)}): ${active.goal.guidance()} Если внешняя работа запущена, используй её прежний ID и только проверку/ожидание. Проверь результат. Если доступны инструменты цели, сначала вызови get_goal({}), затем запиши обновление через update_goal; иначе используй чек-лист с итогом. Исходная цель: ${JSON.stringify(active.goal.objective)}. Если без пользователя продолжить нельзя, назови причину и остановись. Зафиксированные этапы Runtime (заголовок неизменен, ID можно указать перед ним): ${JSON.stringify(active.goal.snapshot())}. Не выполнять отменённые этапы: ${JSON.stringify(active.goal.view().cancelled)}. Квитанции Hub (done — завершение команды на устройстве, не проверка конечного результата): ${JSON.stringify(active.goal.hubCommands())}` }] };
    });
  } };
}
