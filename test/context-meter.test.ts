// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
const fake = vi.hoisted(() => ({ compact: vi.fn(), running: false, provider: null as { providerID: string; modelID: string } | null, limit: undefined as number | undefined, setMonthlyLimit: vi.fn(), windows: null as unknown, quota: null as unknown, model: null as unknown,
  modelsConfig: vi.fn(), saveModelsConfig: vi.fn(async () => ({ path: "models.json", content: "" })), refresh: vi.fn(async () => {}) }));
vi.mock("../src/usage/windows", async (original) => {
  const real = await original<typeof import("../src/usage/windows")>();
  return { ...real, loadMonthlyUsage: vi.fn(async () => fake.windows) };
});
vi.mock("../src/state/store", () => ({
  useAppState: () => ({ activeSessionId: "pi-chat", providers: [{ id: "kimi-coding", name: "Kimi For Coding" }, { id: "deepseek", name: "DeepSeek" }] }),
  store: {
    engineIdFor: () => "pi", isRunning: () => fake.running,
    conversation: () => ({ capabilities: { compaction: true } }),
    compactSession: fake.compact,
    generationSample:()=>undefined,
    decodeRate: () => ({tps:79.5,estimated:true}),
    modelPerformance:()=>({prefill:4820,ttft:2.3,reused:94,fresh:12386,accepted:4.8,proposed:15,used:30515,total:32768,load:98,watts:518,temp:74}),
    contextInfo: () => ({ limit: 262144, threshold: 229376, used: 1000, percent: 0, auto: false, compacting: false }),
    getModelChoice: () => fake.provider,
    modelInfo: () => fake.model,
    monthlyLimit: () => fake.limit,
    setMonthlyLimit: fake.setMonthlyLimit,
    client: { providerUsage: async () => { if (!fake.quota) throw new Error('no quota'); return fake.quota; },
      modelsConfig: fake.modelsConfig, saveModelsConfig: fake.saveModelsConfig },
    refreshModelCatalog: fake.refresh,
  },
}));
import { timeLeft } from '../src/components/ProviderQuota';
import { ContextMeter } from "../src/components/ContextMeter";
import { ModelContextSettings } from "../src/components/ModelContextSettings";
it('loads actual quota on open, switches provider without leaking old numbers and retries', async()=>{
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  fake.provider={providerID:'kz-codex',modelID:'gpt-test'};
  fake.quota={limit7d:{usedRatio:.25,resetAt:new Date(Date.now()+3*86400000+7200000).toISOString()},limit5h:{usedRatio:1,resetAt:null}};
  root=createRoot(document.body.appendChild(document.createElement('div')));
  const render=()=>root.render(createElement(ContextMeter));
  act(render);
  expect(document.querySelector('.provider-quota')).toBeNull();
  await act(async()=>document.querySelector<HTMLButtonElement>('.context-trigger')!.click());
  const panel=()=>document.querySelector('.provider-quota')?.textContent;
  for(const part of ['Codex','5 часов','Осталось 0%','Неделя','Осталось 75%','через 3 д 2 ч'])expect(panel()).toContain(part);
  fake.provider={providerID:'hub-grok',modelID:'grok-4.7'};fake.quota={limit7d:{usedRatio:0,resetAt:'2020-01-01T00:00:00Z'}};
  await act(async()=>render());expect(panel()).toContain('Grok');expect(panel()).not.toContain('75%');expect(panel()).toContain('Время сброса прошло');expect(panel()).toContain('Нет данных: 5 часов');
  fake.provider={providerID:'deepseek',modelID:'test'};fake.quota=null;
  await act(async()=>render());expect(panel()).toContain('не предоставил');
  fake.quota={balance:{available:true,entries:[{currency:'USD',total:12.34,toppedUp:10,granted:2.34}]}};
  await act(async()=>document.querySelector<HTMLButtonElement>('.provider-quota button')!.click());
  expect(panel()).toContain('12,34 USD');expect(panel()).not.toContain('Неделя');
  fake.provider={providerID:'local-qwen4',modelID:'cad-engineer'};act(render);expect(panel()).toBeUndefined();
  expect(timeLeft(61*60000)).toBe('через 1 ч 1 мин');
});
function showSettings() { act(() => root.render(createElement(ModelContextSettings))); }
let root: Root;
afterEach(() => { if (root) act(() => root.unmount()); document.body.innerHTML = ""; vi.unstubAllGlobals(); fake.running = false; fake.provider = null; fake.limit = undefined; fake.windows = null; fake.quota = null; vi.clearAllMocks(); });
it('shows estimated tokens per second and locks compaction while switching',()=>{
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  fake.provider={providerID:'local-glimmer',modelID:'muse-glimmer-1.5-30b-nvfp4'};
  root=createRoot(document.body.appendChild(document.createElement('div')));
  act(()=>root.render(createElement(ContextMeter,{blocked:true})));
  expect(document.querySelector('.decode-rate')?.textContent).toBe('≈79,5 ток/с');
  act(()=>document.querySelector<HTMLButtonElement>('.context-trigger')!.click());
  const panel=document.querySelector('.context-popover')!.textContent!.replace(/\s/g,'');
  for(const field of ['Glimmer1.5','4820ток/с','≈79,5ток/с','2,3с','94%','12386','4,8/15','29,8/32ГиБ','98%','518Вт','74°C'])expect(panel).toContain(field);
  expect([...document.querySelectorAll('button')].find(b=>b.textContent==='Сжать сейчас')?.disabled).toBe(true);
  fake.provider={providerID:'local-qwen',modelID:'qwen38-flash-next'};act(()=>root.render(createElement(ContextMeter,{blocked:false})));
  expect(document.querySelector('.model-metrics')).toBeNull();expect(document.body.textContent).not.toContain('518 Вт');
});
it("offers native compaction for an idle Pi chat and keeps it disabled while running", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const node = document.createElement("div"); document.body.append(node); root = createRoot(node);
  act(() => root.render(createElement(ContextMeter)));
  act(() => document.querySelector<HTMLButtonElement>(".context-trigger")!.click());
  const button = [...document.querySelectorAll("button")].find(b => b.textContent === "Сжать сейчас")!;
  expect(document.querySelector('.context-popover input')).toBeNull();
  expect(button.disabled).toBe(false); act(() => button.click());
  expect(fake.compact).toHaveBeenCalledWith("pi-chat");
  fake.running = true; act(() => root.render(createElement(ContextMeter)));
  expect(button.disabled).toBe(true);
  expect(document.body.textContent).not.toContain("Автосжатие отключено в OpenCode");
});
it('resets only after explicit confirmation without a selected model', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  root = createRoot(document.body.appendChild(document.createElement('div')));
  act(() => root.render(createElement(ContextMeter)));
  act(() => document.querySelector<HTMLButtonElement>('.context-trigger')!.click());
  const click = (text: string) => act(() => [...document.querySelectorAll('button')].find(b => b.textContent === text)!.click());
  click('Сбросить контекст');
  expect(document.body.textContent).toContain('без обращения к модели');
  click('Отмена');
  expect(fake.compact).not.toHaveBeenCalled();
  click('Сбросить контекст');
  click('Подтвердить сброс');
  expect(fake.compact).toHaveBeenCalledExactlyOnceWith('pi-chat', 'context.reset');
});
it("shows monthly Enki consumption and the configured limit next to the context meter", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  fake.provider = { providerID: "kimi-coding", modelID: "k3.1-pro" };
  fake.windows = { usage: { provider: "kimi-coding", tokens: 4000, replies: 3, resetAt: new Date(2026, 11, 1).getTime() }, failures: [] };
  const node = document.createElement("div"); document.body.append(node); root = createRoot(node);
  act(() => root.render(createElement(ContextMeter)));
  act(() => document.querySelector<HTMLButtonElement>(".context-trigger")!.click());
  expect(document.querySelector('.context-popover input')).toBeNull();
  showSettings();
  await act(async () => { await Promise.resolve(); });
  expect(document.body.textContent).toContain("Месячный расход · Kimi For Coding");
  expect(document.body.textContent).toContain("4\u00A0000");
  // Без лимита процентов нет — никаких выдуманных цифр.
  expect(document.body.textContent).not.toContain("Осталось до лимита");
  expect(document.body.textContent).not.toContain("Месяц 40%");
  const input = document.querySelector<HTMLInputElement>('input[aria-label="Месячный лимит провайдера в токенах"]')!;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(input, "10000"); input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  expect(fake.setMonthlyLimit).toHaveBeenCalledWith("kimi-coding", 10000);
  // Пользователь задал лимит: теперь появляются проценты и остаток.
  fake.limit = 10000; await act(async () => root.render(createElement(ModelContextSettings)));
  expect(document.body.textContent).toContain("Осталось до лимита");
  expect(document.body.textContent).toContain("6\u00A0000");
  expect(document.body.textContent).toContain("Месяц 40%");
});

it("says an undeclared context window is a runtime default, not the model's limit", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  fake.provider = { providerID: "kz-codex", modelID: "gpt-6-sol" };
  fake.model = { id: "gpt-6-sol", providerID: "kz-codex", name: "gpt-6-sol", limit: { context: 128_000, output: 16_384, contextIsDefault: true, outputIsDefault: true } };
  const node = document.createElement("div"); document.body.append(node); root = createRoot(node);
  act(() => root.render(createElement(ContextMeter)));
  act(() => document.querySelector<HTMLButtonElement>(".context-trigger")!.click());
  expect(document.querySelector('.context-popover input')).toBeNull();
  expect(document.querySelector('.context-popover')!.textContent!.length).toBeLessThan(180);
  expect(document.body.textContent).toContain('Резервное окно');
  await act(async () => root.render(createElement(ModelContextSettings)));
  const text = document.body.textContent ?? "";
  expect(text).toContain("значение среды выполнения по умолчанию");
  expect(text).toContain("не указаны contextWindow и maxTokens");
  expect(text).toContain("Сжатие выполняет сама среда выполнения, а не провайдер");
  fake.model = { id: "gpt-6-sol", providerID: "kz-codex", name: "gpt-6-sol", limit: { context: 400_000, output: 128_000 } };
  showSettings();
  expect(document.body.textContent ?? "").not.toContain("значение среды выполнения по умолчанию");
});

it("writes declared limits through the runtime writer and never guesses them", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  fake.provider = { providerID: "kz-codex", modelID: "gpt-6-sol" };
  fake.model = { id: "gpt-6-sol", providerID: "kz-codex", name: "gpt-6-sol", limit: { context: 128_000, output: 16_384, contextIsDefault: true, outputIsDefault: true } };
  const content = JSON.stringify({ providers: {
    "kz-codex": { api: "openai-responses", apiKey: "redacted-in-fixture", models: [{ id: "gpt-6-sol", name: "gpt-6-sol", input: ["text"] }] },
    "local-qwen": { models: [{ id: "qwen38-flash-next", contextWindow: 262_144 }] },
  } }, null, 2);
  fake.modelsConfig.mockResolvedValue({ path: "models.json", content, readOnly: false });
  const node = document.createElement("div"); document.body.append(node); root = createRoot(node);
  act(() => root.render(createElement(ContextMeter)));
  act(() => document.querySelector<HTMLButtonElement>(".context-trigger")!.click());
  showSettings();
  const field = (label: string) => document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
  const type = (input: HTMLInputElement, value: string) => act(() => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(input, value); input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const save = () => [...document.querySelectorAll("button")].find(b => b.textContent === "Сохранить лимиты")!;
  // A window smaller than the answer is refused before any write.
  await type(field("Окно контекста модели в токенах"), "1000");
  await type(field("Предел ответа модели в токенах"), "2000");
  await act(async () => save().click());
  expect(fake.saveModelsConfig).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain("окно больше предела ответа");
  await type(field("Окно контекста модели в токенах"), "400000");
  await type(field("Предел ответа модели в токенах"), "128000");
  await act(async () => save().click());
  const [expected, written] = fake.saveModelsConfig.mock.calls[0];
  expect(expected).toBe(content);
  const document_ = JSON.parse(written);
  expect(document_.providers["kz-codex"].models[0]).toMatchObject({ id: "gpt-6-sol", name: "gpt-6-sol", contextWindow: 400_000, maxTokens: 128_000, input: ["text"] });
  // The rest of the owner file, including other providers, is left alone.
  expect(document_.providers["kz-codex"].apiKey).toBe("redacted-in-fixture");
  expect(document_.providers["local-qwen"].models[0].contextWindow).toBe(262_144);
  expect(fake.refresh).toHaveBeenCalled();
  expect(document.body.textContent).toContain("Сохранено: Enki перечитал модели");
});

it("refuses to edit limits while imported settings own models.json", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  fake.provider = { providerID: "kz-codex", modelID: "gpt-6-sol" };
  fake.model = { id: "gpt-6-sol", providerID: "kz-codex", name: "gpt-6-sol", limit: { context: 128_000, output: 16_384, contextIsDefault: true, outputIsDefault: true } };
  fake.modelsConfig.mockResolvedValue({ path: "models.json", content: "{}", readOnly: true });
  const node = document.createElement("div"); document.body.append(node); root = createRoot(node);
  act(() => root.render(createElement(ContextMeter)));
  act(() => document.querySelector<HTMLButtonElement>(".context-trigger")!.click());
  showSettings();
  const values = { "Окно контекста модели в токенах": "400000", "Предел ответа модели в токенах": "128000" };
  for (const [label, value] of Object.entries(values)) act(() => {
    const input = document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(input, value); input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => [...document.querySelectorAll("button")].find(b => b.textContent === "Сохранить лимиты")!.click());
  expect(fake.saveModelsConfig).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain("Активны импортированные настройки моделей");
});

it("does not pretend a provider without an official quota API is still loading", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  fake.provider = { providerID: "openrouter", modelID: "some-model" };
  fake.windows = { usage: { provider: "openrouter", tokens: 100, replies: 1, resetAt: Date.now() }, failures: [] };
  const node = document.createElement("div"); document.body.append(node); root = createRoot(node);
  act(() => root.render(createElement(ContextMeter)));
  act(() => document.querySelector<HTMLButtonElement>(".context-trigger")!.click());
  showSettings();
  await act(async () => { await Promise.resolve(); });
  const text = document.body.textContent ?? "";
  expect(text).toContain("Квота провайдера · openrouter");
  expect(text).toContain("не публикует официальный остаток квоты");
  expect(text).not.toContain("Запрашиваю официальную квоту");
  expect(text).not.toContain("Квота подписки ·");
});

it("shows DeepSeek's official monetary balance without inventing a token quota", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  fake.provider = { providerID: "deepseek", modelID: "deepseek-flash" };
  fake.windows = { usage: { provider: "deepseek", tokens: 1284688599, replies: 50, resetAt: new Date(2026, 11, 1).getTime() }, failures: [] };
  fake.quota = { limit5h: null, limit7d: null, monthTotal: null, monthCode: null, extraUsage: null,
    balance: { available: true, entries: [{ currency: "CNY", total: 110.25, granted: 10, toppedUp: 100.25 }] } };
  const node = document.createElement("div"); document.body.append(node); root = createRoot(node);
  act(() => root.render(createElement(ContextMeter)));
  act(() => document.querySelector<HTMLButtonElement>(".context-trigger")!.click());
  showSettings();
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  const text = document.body.textContent ?? "";
  expect(text).toContain("Официальный баланс · DeepSeek");
  expect(text).toContain("Остаток CNY");
  expect(text).toContain("110,25");
  expect(text).toContain("подарено / пополнено");
  expect(text).toContain("не публикует остаток или расход токенов");
  expect(text).toContain("1\u00A0284\u00A0688\u00A0599");
  expect(text).not.toContain("Осталось до лимита");
});

it("shows the provider's own quota when it answers, with reset times", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  fake.provider = { providerID: "kimi-coding", modelID: "k3.1-pro" };
  fake.windows = { usage: { provider: "kimi-coding", tokens: 1000, replies: 1, resetAt: new Date(2026, 11, 1).getTime() }, failures: [] };
  fake.quota = {
    limit5h: { usedRatio: 1, resetAt: new Date(2026, 10, 9, 17, 51).toISOString() },
    limit7d: null,
    monthTotal: { usedRatio: 0.1341, resetAt: new Date(2026, 11, 8, 17, 3).toISOString() },
    monthCode: { usedRatio: 0.05, resetAt: null },
    extraUsage: null,
  };
  const node = document.createElement("div"); document.body.append(node); root = createRoot(node);
  act(() => root.render(createElement(ContextMeter)));
  act(() => document.querySelector<HTMLButtonElement>(".context-trigger")!.click());
  showSettings();
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  const text = document.body.textContent ?? "";
  expect(text).toContain("Квота подписки · Kimi For Coding");
  expect(text).toContain("5 часов");
  expect(text).toContain("100%");
  expect(text).toContain("Месяц · всего");
  expect(text).toContain("13%");
  expect(text).not.toContain("Неделя");  // отсутствующее окно не выдумывается
  expect(document.querySelectorAll('progress[aria-label^="Израсходовано"]').length).toBe(3); // 5ч, месяц·Код, месяц·всего
});
