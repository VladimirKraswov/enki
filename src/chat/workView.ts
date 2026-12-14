import type { MessagePart } from '../api/types';
import type { SessionChatState } from '../state/chatReducer';

const labels = new Map<string, string>([
  ['read', 'Чтение файла'], ['edit', 'Правка файла'], ['safe_edit', 'Правка файла'], ['write', 'Запись файла'],
  ['repo_inspect', 'Поиск в проекте'], ['bash', 'Команда в терминале'], ['powershell', 'Команда в терминале'],
  ['get_goal', 'Чтение плана'], ['update_goal', 'Обновление плана'], ['use_skill', 'Подключение навыка'],
  ['question', 'Вопрос пользователю'], ['hub_exchange', 'Обмен с Hub'], ['desktop_schedule', 'Работа с таймером'],
]);
export function exchangeLabel(part: MessagePart) {
  const input=part.state?.input;
  if(part.tool==='hub_exchange'&&input&&typeof input==='object'&&'action' in input){
    if(input.action==='log')return 'Журнал Hub · без запуска задачи';
    if(input.action==='send')return 'Сообщение · без запуска задачи';
    if(input.action==='workshop'){
      const output=part.state?.output;
      if(part.state?.status==='completed'&&output&&output.length<4096)try{
        const state=JSON.parse(output)?.state;
        const status=new Map([['queued','в очереди'],['accepted','принято'],['dispatching','отправляется'],['running','начата'],['completed','ход завершён'],['paused','очередь на паузе'],['failed','ошибка'],['cancelled','отменено'],['rejected','отклонено']]);
        return 'Мастерская · '+(status.get(state)??'статус не подтверждён');
      }catch{/* No inferred success for an incomplete receipt. */}
      return 'Обращение в Мастерскую';
    }
  }
}
function action(part: MessagePart) {
  const tool = part.tool ?? '';
  const label = exchangeLabel(part) ?? labels.get(tool) ?? (tool.startsWith('desktop_browser_') ? 'Действие в браузере' : tool.includes('search') ? 'Поиск' : 'Вызов инструмента');
  const input = part.state?.input;
  if (['read','write','edit','safe_edit'].includes(tool) && input && typeof input === 'object' && 'path' in input && typeof input.path === 'string') {
    const name = input.path.split(/[\\/]/).pop();
    if (name && /^[\p{L}\p{N}_.() -]{1,64}$/u.test(name)) return `${label}: ${name}`;
  }
  return label;
}

type Step = { id: string; title: string; complete: boolean };
function reportedPlan(raw?: string) {
  if (!raw || raw.length > 64000) return;
  try {
    const goal = JSON.parse(raw);
    if (typeof goal?.goalId !== 'string' || !Array.isArray(goal.steps) || goal.steps.length < 2 || goal.steps.length > 8) return;
    if (!goal.steps.every((s: Step, i: number) => s?.id === `G${i+1}` && typeof s.title === 'string' && s.title.trim() && s.title.length <= 300 && typeof s.complete === 'boolean')) return;
    const cancelled = new Set(Array.isArray(goal.cancelled) ? goal.cancelled : []);
    const steps: Step[] = goal.steps.filter((step:Step)=>!cancelled.has(step.id)).map(({id,title,complete}: Step) => ({id,title,complete}));
    if (!steps.length) return;
    const minutes = goal.state === 'continue' && goal.wait?.minutes;
    return { steps, blocked: goal.state === 'blocked', minutes: Number.isInteger(minutes) && minutes >= 1 && minutes <= 60 ? Number(minutes) : undefined };
  } catch { return; }
}

type Item = { id: string; label: string; failed: boolean; duration?: number };
export type WorkView = { recent: Item[]; plan?: ReturnType<typeof reportedPlan>; current?: string; currentId?: string; start?: number; outputAt?: number };

// Only this turn, bounded even on imported histories. No command text, stdout, reasoning or goal evidence.
export function workView(slot: Pick<SessionChatState,'messages'|'messageOrder'|'parts'|'partsByMessage'>): WorkView {
  const view: WorkView = { recent: [] };
  const order = slot.messageOrder;
  let budget = 160, sawReport = false;
  for (let i = order.length - 1; i >= Math.max(0, order.length - 80) && budget > 0; i--) {
    const message = slot.messages[order[i]];
    if (message?.role !== 'assistant') break;
    const ids = slot.partsByMessage[message.id] ?? [];
    for (let j = ids.length - 1; j >= 0 && budget-- > 0; j--) {
      const part = slot.parts[ids[j]];
      if (part?.type !== 'tool' || !part.state || part.sessionID !== message.sessionID || part.messageID !== message.id) continue;
      const { status, time } = part.state;
      if (status === 'running' && i === order.length - 1) {
        view.current = action(part); view.currentId = part.id; view.start = time?.start; view.outputAt = time?.output;
      }
      if (status !== 'completed' && status !== 'error') continue;
      if (part.tool === 'update_goal' || part.tool === 'get_goal') {
        if (!sawReport && status === 'completed') { view.plan = reportedPlan(part.state.output); sawReport = true; }
        if (status === 'completed') continue;
      }
      if (view.recent.length < 3) view.recent.unshift({ id: part.id, label: action(part), failed: status === 'error',
        duration: time?.start && time.end && time.end >= time.start ? Math.floor((time.end-time.start)/1000) : undefined });
    }
    if (sawReport && view.recent.length === 3) break;
  }
  return view;
}
