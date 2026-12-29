import { useEffect, useState } from 'react';
import { store } from '../state/store';

type Policy = { mode: string; max: number; models: string[] };
type Job = {
  key: string;
  title: string;
  state: string;
  role: string;
  model: { providerID: string; modelID: string };
  writable: boolean;
  applied?: string[];
};
type View = { jobs: Job[]; policy: Policy };
type Detail = {
  truncated?: boolean;
  result?: string;
  error?: string;
  diff?: string;
  files?: { name: string; conflict: boolean }[];
  digest?: string;
  directory?: string;
};
const labels: Record<string, string> = {
  accepted: 'В очереди',
  dispatching: 'Подготовка',
  running: 'Работает',
  completed: 'Завершён',
  failed: 'Ошибка',
  rejected: 'Отклонён',
  cancelled: 'Остановлен',
  uncertain: 'Проверьте результат',
  unconfirmed: 'Запуск не подтверждён',
};
const busy = (j: Job) => ['accepted', 'dispatching', 'running'].includes(j.state);
export function WorkerPanel({
  id,
  directory,
  running,
  models,
}: {
  id: string;
  directory: string;
  running: boolean;
  models: { value: string; label: string }[];
}) {
  const client = store.maybeBackend()?.client;
  const [view, set] = useState<View>(),
    [open, toggle] = useState(false),
    [error, fail] = useState(''),
    [pending, lock] = useState(false),
    [rev, reload] = useState(0);
  const [detail, show] = useState<(Detail & { key: string }) | null>(null);
  const url = `/sessions/${encodeURIComponent(id)}/workers`;
  const count = view?.jobs.filter(busy).length ?? 0;
  useEffect(() => {
    if (!client) return;
    const c = new AbortController();
    let timer: number | undefined;
    async function load() {
      try {
        const data = await client!.request<View>('GET', url, { query: { directory }, signal: c.signal });
        if (!c.signal.aborted && Array.isArray(data?.jobs)) set(data);
      } catch (e) {
        if (open && !c.signal.aborted) fail(String(e));
      } finally {
        if (!c.signal.aborted && (running || count)) timer = window.setTimeout(load, 3000);
      }
    }
    void load();
    return () => {
      c.abort();
      window.clearTimeout(timer);
    };
  }, [client, directory, url, rev, running, count, open]);
  if (!view || !client) return null;
  async function act(action: string, key?: string, patch?: Partial<Policy>) {
    if (pending) return;
    lock(true);
    fail('');
    try {
      const data = await client!.request<Detail>('POST', url, {
        query: { directory },
        body: {
          action,
          key,
          ...(patch ? { ...view!.policy, ...patch } : {}),
          ...(action === 'apply' ? { digest: detail?.digest } : {}),
        },
      });
      show(key && ['result', 'review', 'history'].includes(action) ? { ...data, key } : null);
      reload((x) => x + 1);
    } catch (e) {
      fail(e instanceof Error ? e.message : String(e));
    } finally {
      lock(false);
    }
  }
  const { policy, jobs } = view;
  return (
    <section className="worker-panel">
      <button type="button" aria-expanded={open} onClick={() => toggle(!open)}>
        Воркеры{jobs.length ? ` · ${count} в работе · ${jobs.length} всего` : ''} {open ? '▴' : '▾'}
      </button>
      {open && (
        <div className="worker-list">
          <fieldset disabled={pending}>
            <legend>Делегирование в этом чате</legend>
            <select
              aria-label="Когда делегировать"
              value={policy.mode}
              onChange={(e) => void act('policy', undefined, { mode: e.target.value })}
            >
              <option value="explicit">По моей просьбе</option>
              <option value="auto">На усмотрение агента</option>
              <option value="off">Отключено</option>
            </select>
            <label>
              {' '}
              Одновременно{' '}
              <select
                value={policy.max}
                onChange={(e) => void act('policy', undefined, { max: Number(e.target.value) })}
              >
                {[1, 2, 3, 4].map((n) => (
                  <option key={n}>{n}</option>
                ))}
              </select>
            </label>
            <details>
              <summary>Разрешённые модели: {policy.models.length || 'все доступные'}</summary>
              {models.map((m) => (
                <label key={m.value}>
                  <input
                    type="checkbox"
                    checked={policy.models.includes(m.value)}
                    onChange={(e) =>
                      void act('policy', undefined, {
                        models: e.target.checked
                          ? [...policy.models, m.value]
                          : policy.models.filter((x) => x !== m.value),
                      })
                    }
                  />
                  {m.label}
                </label>
              ))}
              <small>
                Пустой список разрешает все подключения. Облачные модели получают поручение и выбранные файлы,
                расходуют квоту или средства.
              </small>
            </details>
          </fieldset>
          {count > 1 && (
            <button disabled={pending} onClick={() => void act('cancel-all')}>
              Остановить всех
            </button>
          )}
          {!jobs.length && (
            <p>
              Напишите, что поручить воркерам и какие модели использовать. Каждый работает в отдельной копии
              выбранных файлов.
            </p>
          )}
          {error && <p role="alert">{error}</p>}
          {[...jobs].reverse().map((j) => (
            <article key={j.key}>
              <strong>{j.title}</strong> · {j.model.modelID} ·{' '}
              {j.applied ? 'Применено' : (labels[j.state] ?? j.state)}
              <button disabled={pending} onClick={() => void act('history', j.key)}>
                История
              </button>
              {busy(j) ? (
                <button disabled={pending} onClick={() => void act('cancel', j.key)}>
                  Остановить
                </button>
              ) : (
                <button disabled={pending} onClick={() => void act('result', j.key)}>
                  Отчёт
                </button>
              )}
              {j.writable && !j.applied && j.state === 'completed' && (
                <button disabled={pending} onClick={() => void act('review', j.key)}>
                  Изменения
                </button>
              )}
              {detail?.key === j.key && (
                <>
                  <pre>{detail.result || detail.error || detail.diff || 'Нет данных'}</pre>
                  {detail.truncated && (
                    <p>Показана только часть изменений. Проверьте рабочую копию перед применением.</p>
                  )}
                  {detail.directory && <small>{detail.directory}</small>}
                  {detail.files?.map((f) => (
                    <div role={f.conflict ? 'alert' : undefined} key={f.name}>
                      {f.name}
                      {f.conflict ? ' — конфликт' : ''}
                    </div>
                  ))}
                  {!!detail.files?.length && (
                    <button
                      disabled={pending || running || detail.truncated || detail.files.some((f) => f.conflict)}
                      onClick={() => void act('apply', j.key)}
                    >
                      Применить в проект
                    </button>
                  )}
                  <button onClick={() => show(null)}>Скрыть</button>
                </>
              )}
            </article>
          ))}
        </div>
      )}
    </section>
  );
}
