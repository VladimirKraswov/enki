import { useEffect, useState, type ReactNode } from 'react';
import type { WorkView } from '../chat/workView';
import type { SessionStatus } from '../api/types';
import { InferenceStatus, inferenceLabel } from './InferenceStatus';

export function executionPhase(input: {
  status?: SessionStatus; activeTool?: string; permission?: boolean; question?: boolean; unconfirmed?: boolean;
  outcome?: 'completed' | 'failed' | 'cancelled' | null;
}) {
  const { status, activeTool, permission, question, unconfirmed } = input;
  if (unconfirmed) return { kind: 'unknown', title: 'Выполнение не подтверждено' } as const;
  if (permission) return { kind: 'permission', title: 'Ожидает вашего разрешения' } as const;
  if (question) return { kind: 'question', title: 'Ожидает вашего ответа' } as const;
  if (status?.type === 'retry') return { kind: 'retry', title: status.message ?? 'Повтор подключения…' } as const;
  if (status?.type === 'waiting') return { kind: 'waiting', title: status.message ?? 'Ожидание следующего шага' } as const;
  if (status?.type === 'busy') {
    if (activeTool) return { kind: 'tool', title: activeTool === 'bash' || activeTool === 'powershell'
      ? 'Выполняется команда. Агент ждёт её результат.' : `Выполняется инструмент: ${activeTool}` } as const;
    if (status.inference) return { kind: 'model', title: inferenceLabel(status.inference), progress: status.inference } as const;
    return { kind: 'busy', title: 'Агент работает…' } as const;
  }
  if (input.outcome === 'completed') return { kind: 'settled', title: 'Runtime завершил запрос' } as const;
  if (input.outcome === 'failed') return { kind: 'settled', title: 'Запрос завершился с ошибкой' } as const;
  if (input.outcome === 'cancelled') return { kind: 'settled', title: 'Запрос остановлен' } as const;
  return null;
}

function duration(seconds: number) {
  return seconds < 1 ? '< 1 с' : seconds < 60 ? `${seconds} с` : `${Math.floor(seconds / 60)} мин ${seconds % 60} с`;
}
function Elapsed({ start, outputAt }: { start?: number; outputAt?: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  if (!start || start < 1e12 || start > now) return null;
  const last = outputAt && outputAt >= start && outputAt <= now ? outputAt : start;
  return <time>Идёт {duration(Math.floor((now-start)/1000))}{now-last >= 15000 && ` · Без нового вывода ${duration(Math.floor((now-last)/1000))}`}</time>;
}

export function ExecutionCard({ phase, detail, children, work, verification }: {
  verification?: string;
  phase: NonNullable<ReturnType<typeof executionPhase>>; detail?: string; children?: ReactNode; work?: WorkView;
}) {
  const attention = phase.kind === 'question' || phase.kind === 'permission';
  const running = phase.kind === 'tool' || phase.kind === 'busy' || phase.kind === 'retry';
  const [open, setOpen] = useState(false);
  const settled = phase.kind === 'settled', unknown = phase.kind === 'unknown';
  const plan = !unknown ? work?.plan : undefined;
  const next = plan?.steps.find(s => !s.complete);
  const recent = !settled && !unknown && !attention ? work?.recent : undefined;
  const caption = attention ? 'Нужно ваше участие' : unknown ? 'Нет подтверждения' : settled ? 'Итог запроса' : phase.kind === 'retry' ? 'Переподключение' : phase.kind === 'waiting' ? 'Ожидание' : 'Сейчас';
  const title = phase.kind === 'tool' && work?.current ? work.current : phase.kind === 'busy' ? 'Агент работает · нет данных о текущем действии' : phase.title;
  return <section className="execution-card" data-phase={phase.kind} aria-label="Состояние запроса">
    <div className="work-head">
      <span className="work-caption">{caption}</span>
      {phase.kind === 'tool' && work?.start && <Elapsed key={work.currentId} start={work.start} outputAt={work.outputAt} />}
      <strong className={`status-line${attention ? ' waiting-for-user' : ''}`} role={unknown ? 'alert' : 'status'}>
        {(running || phase.kind === 'model') && <span className="tool-spinner" aria-hidden />}{title}{detail && `: ${detail}`}
      </strong>
    </div>
    {settled && verification && <p className="work-verification">{verification}</p>}
    {attention && <p>Ответьте ниже, чтобы агент мог продолжить.</p>}
    {unknown && <><p>Проверьте связь; не отправляйте тот же запрос повторно, пока его состояние неизвестно.</p>{children}</>}
    {phase.kind === 'tool' && title === 'Команда в терминале' && <p className="work-explain">Агент ждёт результат команды.</p>}
    {plan && !attention && <div className="work-plan"><b>По плану агента: {plan.steps.filter(s => s.complete).length} из {plan.steps.length}</b>
      {next && <span>Открытый этап: {next.title}</span>}
      {plan.blocked && <span>Агент сообщил о препятствии.</span>}
      {plan.minutes && <span>Агент запросил повторную проверку через {plan.minutes} мин. Это не подтверждение запуска таймера.</span>}
    </div>}
    {!!recent?.length && <ol className="work-events" aria-label="Последние действия">{recent.map(item => <li key={item.id} data-failed={item.failed}>
      <span aria-hidden>{item.failed ? '!' : '✓'}</span><span>{item.failed ? 'Ошибка: ' : ''}{item.label}</span>
      {item.duration !== undefined && <time>{duration(item.duration)}</time>}
    </li>)}</ol>}
    {!unknown && <details onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{plan ? 'Этапы и действия' : 'Подробности запроса'}</summary>
    <div className="execution-detail">
      {plan && <ol>{plan.steps.map(s => <li key={s.id}>{s.complete ? 'Выполнено' : 'Открыто'} · {s.title}</li>)}</ol>}
      {phase.kind === 'model' && open && <InferenceStatus progress={phase.progress} />}
      {attention && <p>Агент ждёт вашего решения. Повторно отправлять задание не нужно.</p>}
      {['tool', 'retry', 'waiting', 'busy'].includes(phase.kind) && <p>Запрос уже обрабатывается. Повторная отправка не нужна.</p>}
      {phase.kind === 'settled' && <p>Статус подтверждает завершение запроса в Enki, а не успешность каждой внешней операции.</p>}
      {children}
    </div>
    </details>}
  </section>;
}
