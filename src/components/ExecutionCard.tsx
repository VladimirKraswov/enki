import { useEffect, useState, type ReactNode } from 'react';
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

function ObservedDuration({ open }: { open: boolean }) {
  const [started] = useState(Date.now);
  const [now, setNow] = useState(started);
  useEffect(() => {
    if (!open) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [open]);
  const seconds = Math.max(0, Math.floor((now - started) / 1000));
  return <small>Фаза наблюдается в этом окне: {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}</small>;
}

export function ExecutionCard({ phase, detail, children }: {
  phase: NonNullable<ReturnType<typeof executionPhase>>; detail?: string; children?: ReactNode;
}) {
  const attention = phase.kind === 'question' || phase.kind === 'permission';
  const running = phase.kind === 'tool' || phase.kind === 'busy' || phase.kind === 'retry';
  const [open, setOpen] = useState(false);
  return <details className="execution-card" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary><span className={`status-line${attention ? ' waiting-for-user' : ''}`} role={phase.kind === 'unknown' ? 'alert' : 'status'}>
      {(running || phase.kind === 'model') && <span className="tool-spinner" aria-hidden />}{phase.title}{detail && `: ${detail}`}
    </span></summary>
    <div className="execution-detail">
      {(running || attention || phase.kind === 'waiting') && <ObservedDuration open={open} key={`${phase.kind}:${phase.kind === 'retry' || phase.kind === 'waiting' ? '' : phase.title}`} />}
      {phase.kind === 'model' && open && <InferenceStatus progress={phase.progress} />}
      {phase.kind === 'unknown' && <p>Проверьте связь; не отправляйте тот же запрос повторно, пока его состояние неизвестно.</p>}
      {(phase.kind === 'question' || phase.kind === 'permission') && <p>Ответьте на карточку под этим статусом, чтобы продолжить.</p>}
      {['tool', 'retry', 'waiting', 'busy'].includes(phase.kind) && <p>Запрос уже обрабатывается. Повторная отправка не нужна.</p>}
      {phase.kind === 'settled' && <p>Статус подтверждает завершение запроса в Enki, а не успешность каждой внешней операции.</p>}
      {children}
    </div>
  </details>;
}
