import { useEffect, useState } from 'react';
import {HarnessSettings} from './HarnessSettings';
import { store, useAppState } from "../state/store";
import { limitPercent, loadMonthlyUsage } from "../usage/windows";
import type { ProviderUsage } from "../../src-tauri/resources/agent/src/models/usage";
import type { ModelInfo } from "../api/types";

function ModelLimits({ model }: { model: ModelInfo }) {
  const [context, setContext] = useState(model.limit?.contextIsDefault ? '' : String(model.limit?.context ?? ''));
  const [output, setOutput] = useState(model.limit?.outputIsDefault ? '' : String(model.limit?.output ?? ''));
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ error: boolean; text: string } | null>(null);
  const numbers = (value: string) => /^\d{1,9}$/.test(value.trim()) ? Number(value.trim()) : null;
  const save = async () => {
    const window = numbers(context), answer = !output.trim() && model.limit?.outputIsDefault ? model.limit.output : numbers(output);
    if (!window || !answer || window <= answer) {
      setNote({ error: true, text: "Нужны целые числа: окно больше предела ответа." }); return;
    }
    setBusy(true); setNote(null);
    try {
      const client = store.client;
      const config = await client.modelsConfig();
      if (config.readOnly) throw new Error("Активны импортированные настройки моделей: изменить лимиты здесь нельзя.");
      let parsed: { providers?: Record<string, { models?: Array<Record<string, unknown>> }> };
      try { parsed = JSON.parse(config.content || "{}"); }
      catch { throw new Error("models.json не разбирается как JSON; лимиты не изменены."); }
      const provider = parsed.providers?.[model.providerID];
      const entry = provider?.models?.find(item => item?.id === model.id);
      if (!entry) throw new Error("В models.json нет записи этой модели: лимиты не изменены.");
      if (client !== store.client || (entry.contextWindow ?? undefined) !== (model.limit?.contextIsDefault ? undefined : model.limit?.context) || (entry.maxTokens ?? undefined) !== (model.limit?.outputIsDefault ? undefined : model.limit?.output)) throw new Error('Настройки изменились. Обновите список моделей.');
      entry.contextWindow = window;
      if (output.trim()) entry.maxTokens = answer;
      await client.saveModelsConfig(config.content, JSON.stringify(parsed, null, 2) + "\n");
      await store.refreshModelCatalog();
      setNote({ error: false, text: "Сохранено: Enki перечитал модели." });

    } catch (error) { setNote({ error: true, text: error instanceof Error ? error.message : String(error) }); }
    finally { setBusy(false); }
  };
  return <div className="model-limits">
    <p className="muted">В токенах. Выбор здесь не меняет модель чата.</p>
    <div className="model-limits-row">
      <label>Окно контекста<input inputMode="numeric" value={context} disabled={busy}
        aria-label="Окно контекста модели в токенах" placeholder="например, 400000"
        onChange={event => setContext(event.target.value)} /></label>
      <label>Предел ответа<input inputMode="numeric" value={output} disabled={busy}
        aria-label="Предел ответа модели в токенах" placeholder={String(model.limit?.output ?? 'по умолчанию')}
        onChange={event => setOutput(event.target.value)} /></label>
    </div>
    <button className="btn small" disabled={busy} onClick={() => void save()}>{busy ? "Сохраняю…" : "Сохранить лимиты"}</button>
    {note && <p className={note.error ? "model-limits-error" : "muted"} role={note.error ? "alert" : "status"}>{note.text}</p>}
  </div>;
}

export function ModelContextSettings() {
  const s = useAppState();
  const [pick, setPick] = useState<{providerID:string;modelID:string}|null>(null);
  const models = s.providers.flatMap(p => Object.values(p.models ?? {}));
  const choice = pick ?? store.getModelChoice() ?? (models[0] && {providerID:models[0].providerID, modelID:models[0].id});
  const provider = choice?.providerID ?? null;
  const selected = choice ? store.modelInfo(choice.providerID, choice.modelID) : null;
  const contextIsDefault = selected?.limit?.contextIsDefault;
  const n = (x: number | null) => x === null ? '—' : x.toLocaleString('ru-RU');
  const key = JSON.stringify([provider,choice?.modelID]);
  const limit = provider ? store.monthlyLimit(provider) : undefined;
  const [quota, setQuota] = useState<ProviderUsage | null>(null);
  const [quotaError, setQuotaError] = useState("");
  const [quotaReload, setQuotaReload] = useState(0);
  const [monthly, setMonthly] = useState<Awaited<ReturnType<typeof loadMonthlyUsage>> | null>(null);
  const [monthlyFailed, setMonthlyFailed] = useState(false);
  const [draftLimit, setDraftLimit] = useState<string | null>(null);
  // Only providers that actually publish a quota are asked (Kimi Code `/usages`);
  // others keep the honest local counter below.
  const QUOTA_PROVIDERS = new Set(["kimi-coding", "deepseek"]);
  const supportsQuota = !!provider && QUOTA_PROVIDERS.has(provider);
  const providerName = s.providers?.find(item => item.id === provider)?.name ?? provider;
  useEffect(() => {
    if (!provider || !choice || !supportsQuota) { setQuota(null); setQuotaError(""); return; }
    let live = true;
    setQuota(null); setQuotaError("");
    void store.client.providerUsage(provider, choice.modelID)
      .then(value => { if (live) setQuota(value); })
      .catch(error => { if (live) setQuotaError(error instanceof Error ? error.message : String(error)); });
    return () => { live = false; };
  }, [provider, choice?.modelID, supportsQuota, quotaReload]);
  useEffect(() => {
    if (!supportsQuota) return;
    const timer = setInterval(() => setQuotaReload(value => value + 1), 60_000);
    return () => clearInterval(timer);
  }, [supportsQuota]);
  useEffect(() => {
    if (!provider) return;
    let alive = true;
    setMonthly(null); setMonthlyFailed(false); setDraftLimit(null);
    void loadMonthlyUsage(provider).then(value => { if (alive) setMonthly(value); }).catch(() => { if (alive) setMonthlyFailed(true); });
    return () => { alive = false; };
  }, [provider]);
  const monthPercent = monthly && limit !== undefined ? limitPercent(monthly.usage.tokens, limit) : null;
  const saveLimit = (value: string) => {
    if (!provider) return;
    const parsed = Number(value);
    store.setMonthlyLimit(provider, value.trim() !== "" && Number.isFinite(parsed) && parsed > 0 ? parsed : undefined);
    setDraftLimit(null);
  };
  return <section className="setting-group context-settings">
    <h2>Контекст моделей</h2>
    <div className="setting-card">
      <label>Модель<select aria-label="Модель для настройки контекста" value={key} onChange={e => {
        const [providerID,modelID] = JSON.parse(e.target.value); setPick({providerID,modelID});
      }}>{models.map(m => { const id = JSON.stringify([m.providerID,m.id]); return <option key={id} value={id}>{m.providerID} / {m.name || m.id}</option>; })}</select></label>
      {selected ? <>
        <div className="kv"><span>Окно / ответ</span><b>{n(selected.limit?.context ?? null)} / {n(selected.limit?.output ?? null)}</b></div>
        {contextIsDefault && <p>Окно — значение среды выполнения по умолчанию: {selected.limit?.outputIsDefault ? 'не указаны contextWindow и maxTokens' : 'не указан contextWindow'}. Сжатие выполняет сама среда выполнения, а не провайдер.</p>}
        {!contextIsDefault && selected.limit?.outputIsDefault && <p>Предел ответа не указан. Используется резервное значение.</p>}
        <HarnessSettings key={`harness-${key}-${s.prefs?.workspaceKey??s.prefs?.endpoint??''}`} providerID={selected.providerID} modelID={selected.id}/>
        <ModelLimits key={key} model={selected}/>
      </> : <p>Модель не найдена.</p>}
    </div>
    <h2>Расход и квоты</h2>
    <div className="setting-card">
      {monthPercent !== null && <span className="context-month" role="status"
        title={`Месячный расход ${provider}: ${n(monthly!.usage.tokens)} токенов из ${n(limit!)}. Остаток по данным Enki, а не по квоте провайдера.`}>
        Месяц {monthPercent}%</span>}
        {provider && <>
          <strong>{provider === "deepseek" ? "Официальный баланс" : supportsQuota ? "Квота подписки" : "Квота провайдера"} · {providerName}</strong>
          {supportsQuota && <button className="btn small" onClick={() => setQuotaReload(value => value + 1)}>Обновить данные провайдера</button>}
          {!supportsQuota ? <p className="muted">Провайдер не публикует официальный остаток квоты. Ниже — расход по записям Enki на этом устройстве; это не данные кабинета провайдера.</p>
          : quota ? <>
            {quota.balance && <>
              <div className="kv"><span>Доступность API</span><b>{quota.balance.available ? "доступен" : "недоступен"}</b></div>
              {quota.balance.entries.map(item => <div key={item.currency}>
                <div className="kv"><span>Остаток {item.currency}</span><b>{item.total.toLocaleString("ru-RU", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</b></div>
                <div className="kv"><span>Из них подарено / пополнено</span><b>{item.granted.toLocaleString("ru-RU")} / {item.toppedUp.toLocaleString("ru-RU")}</b></div>
              </div>)}
              <p className="muted">Официальный денежный баланс DeepSeek. API провайдера не публикует остаток или расход токенов; ниже — точный расход по истории Enki.</p>
            </>}
            {([["5 часов", quota.limit5h], ["Неделя", quota.limit7d], ["Месяц · Код", quota.monthCode], ["Месяц · всего", quota.monthTotal]] as const)
              .filter(([, entry]) => !!entry)
              .map(([label, entry]) => <div key={label}>
                <div className="kv">
                  <span>{label}</span>
                  <b>{Math.round(entry!.usedRatio * 100)}%{entry!.resetAt ? ` · сброс ${new Date(entry!.resetAt).toLocaleString("ru-RU", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })}` : ""}</b>
                </div>
                <progress max={100} value={Math.round(entry!.usedRatio * 100)} aria-label={`Израсходовано: ${label}`} />
              </div>)}
            {quota.extraUsage && <div className="kv"><span>Доп. квота</span><b>{quota.extraUsage.monthlyChargeLimitEnabled ? "включена" : "не включена"} · {Math.round(quota.extraUsage.balanceCents / 100).toLocaleString("ru-RU")} {quota.extraUsage.currency === "CNY" ? "¥" : quota.extraUsage.currency}</b></div>}
          </> : <p className="muted">{quotaError ? `Не удалось получить ${providerName}: ${quotaError}` : `Запрашиваю официальные данные ${providerName}…`}</p>}
          <strong>Месячный расход · {providerName}</strong>
          <div className="kv">
            <span>Токенов с 1-го числа</span>
            <b>{monthly ? n(monthly.usage.tokens) : monthlyFailed ? "не удалось загрузить" : "…"}</b>
          </div>
          {monthly && <div className="kv">
            <span>Сброс счёта (1-е число)</span>
            <b>{new Date(monthly.usage.resetAt).toLocaleDateString("ru-RU")}</b>
          </div>}
          {monthly && limit !== undefined && monthPercent !== null && <>
            <div className="kv">
              <span>Осталось до лимита</span>
              <b>{n(Math.max(0, limit - monthly.usage.tokens))} ({Math.max(0, 100 - monthPercent)}%)</b>
            </div>
            <progress max={100} value={monthPercent} aria-label="Израсходовано месячного лимита" />
          </>}
          <label className="kv">
            <span>Месячный лимит, токенов</span>
            <input type="number" min={0} step={1000} placeholder="не задан"
              aria-label="Месячный лимит провайдера в токенах"
              value={draftLimit ?? (limit !== undefined ? String(limit) : "")}
              onChange={e => setDraftLimit(e.target.value)}
              onBlur={e => saveLimit(e.target.value)}
              onKeyDown={e => { if (e.key === "Enter") saveLimit((e.target as HTMLInputElement).value); }} />
          </label>
          <p className="muted">{supportsQuota ? "Официальные данные провайдера показаны выше. " : ""}Нижний месячный расход считается по записям Enki на этом устройстве и не является остатком подписки или балансом. Без заданного лимита процентов нет, с заданным — «расход / ваш лимит».</p>
        </>}
    </div>
  </section>;
}
