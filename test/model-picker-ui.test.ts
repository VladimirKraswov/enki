// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { SelectMenu } from "../src/components/SelectMenu";
import { ModelSelectionDialog } from "../src/components/ModelSelectionDialog";

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); document.body.innerHTML = ""; });

it("keeps offline rows selectable and refresh accessible, including an empty catalog", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  const node = document.createElement("div"); document.body.append(node);
  const root = createRoot(node), refresh = vi.fn(), select = vi.fn();
  const props = { label: "Модель", value: "gpu/base", options: [{ value: "gpu/base", label: "Base", detail: "сервис недоступен" }], onChange: select, onRefresh: refresh };
  try {
    act(() => root.render(createElement(SelectMenu, props)));
    act(() => node.querySelector("button")!.click());
    expect(document.querySelector('[role="option"]')?.textContent).toContain("сервис недоступен");
    const refreshButton = [...document.querySelectorAll("button")].find(b => b.textContent === "Обновить список")!;
    act(() => refreshButton.click());
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(select).not.toHaveBeenCalled();
    act(() => root.render(createElement(SelectMenu, { ...props, refreshing: true, refreshError: "offline" })));
    expect([...document.querySelectorAll("button")].find(b => b.textContent === "Обновление…")?.disabled).toBe(true);
    act(() => root.render(createElement(SelectMenu, { ...props, options: [], refreshError: "offline" })));
    expect(document.body.textContent).toContain("Доступных моделей пока нет.");
    expect(document.querySelector('[role="status"]')?.textContent).toBe("offline");
    act(() => root.render(createElement(SelectMenu, props)));
    act(() => (document.querySelector('[role="option"]') as HTMLButtonElement).click());
    expect(select).toHaveBeenCalledWith("gpu/base");
  } finally { act(() => root.unmount()); }
});

it("tints DeepSeek rows during peak hours and shows the cheaper-in countdown", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  const node = document.createElement("div"); document.body.append(node);
  const root = createRoot(node);
  const options = [
    { value: "deepseek/deepseek-flash", label: "DeepSeek Flash", detail: "deepseek", peak: { note: "дешевле через 2 ч 15 мин" } },
    { value: "local/model", label: "Local" },
  ];
  try {
    act(() => root.render(createElement(SelectMenu, { label: "Модель", value: "local/model", options, onChange: () => {} })));
    act(() => node.querySelector("button")!.click());
    const rows = [...document.querySelectorAll('[role="option"]')];
    const peakRow = rows.find(r => r.textContent?.includes("дешевле через"));
    expect(peakRow).toBeDefined();
    expect(peakRow!.className).toContain("select-option-peak");
    expect(peakRow!.textContent).toContain("дорого · дешевле через 2 ч 15 мин");
    // A row without the hint stays untinted.
    const plain = rows.find(r => r.textContent?.includes("Local"));
    expect(plain!.className).not.toContain("select-option-peak");
  } finally { act(() => root.unmount()); }
});

it("labels sections without making their headings selectable and removes empty sections after search", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  const node = document.createElement("div"); document.body.append(node); const root = createRoot(node);
  const options = [
    { value: "local/qwen", label: "Qwen", section: "Мои локальные модели" },
    { value: "cloud/deepseek", label: "DeepSeek", section: "Платные модели" },
    ...Array.from({ length: 7 }, (_, i) => ({ value: `free/${i}`, label: `Free ${i}`, section: "Бесплатные модели" })),
  ];
  try {
    act(() => root.render(createElement(SelectMenu, { label: "Модель", value: "local/qwen", options, onChange: () => {} })));
    act(() => node.querySelector("button")!.click());
    expect([...document.querySelectorAll('[role="group"]')].map(g => g.getAttribute("aria-label"))).toEqual(["Мои локальные модели", "Платные модели", "Бесплатные модели"]);
    expect(document.querySelectorAll('[role="option"]')).toHaveLength(9);
    const input = document.querySelector<HTMLInputElement>('[aria-label="Поиск: Модель"]')!;
    act(() => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "DeepSeek"); input.dispatchEvent(new Event("input", { bubbles: true })); });
    expect(document.querySelectorAll('[role="group"]')).toHaveLength(1);
    expect(document.querySelector('[role="group"]')?.getAttribute("aria-label")).toBe("Платные модели");
  } finally { act(() => root.unmount()); }
});

it('searches for Дипсик and shows the shared denial once without enabling either model',()=>{
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT',true);
  vi.stubGlobal('ResizeObserver',class {observe(){} disconnect(){}});
  const node=document.body.appendChild(document.createElement('div')),root=createRoot(node),select=vi.fn();
  const options=['Flash','Pro'].map(label=>({label,value:'deepseek/'+label,disabled:true,section:'DeepSeek',detail:'Нет доступных средств'}));
  try {
    act(()=>root.render(createElement(SelectMenu,{label:'Модель',className:'composer-model-picker',value:'',options,onChange:select,onRefresh:vi.fn()})));
    act(()=>node.querySelector('button')!.click());
    const input=document.querySelector<HTMLInputElement>('input')!;
    act(()=>{Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(input,'Дипсик');input.dispatchEvent(new Event('input',{bubbles:true}));});
    const rows=document.querySelectorAll<HTMLButtonElement>('[role=option]');expect(rows).toHaveLength(2);
    expect(document.body.textContent?.match(/Нет доступных средств/g)).toHaveLength(1);
    for(const row of rows){expect(row.disabled).toBe(true);row.click();}expect(select).not.toHaveBeenCalled();
  }finally{act(()=>root.unmount());}
});

it("points the user to a consent question the waiting transition is blocked on", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  HTMLDialogElement.prototype.showModal = vi.fn(function(this: HTMLDialogElement) { this.open = true; });
  HTMLDialogElement.prototype.close = vi.fn(function(this: HTMLDialogElement) { this.open = false; });
  const node = document.createElement("div"); document.body.append(node);
  const root = createRoot(node), close = vi.fn();
  const question = "Модель a/x не может сжать историю перед переходом в b/y: исчерпан лимит запросов провайдера. Сжать историю моделью DeepSeek Flash?";
  try {
    act(() => root.render(createElement(ModelSelectionDialog,
      { label: "Y", pending: true, error: "", progress: "Сжимаем историю. Полная история останется в чате…", question, onRetry: vi.fn(), onClose: close })));
    expect(node.textContent).toContain("Модель ждёт ответа в чате");
    expect(node.textContent).toContain("DeepSeek Flash");
    const go = [...node.querySelectorAll("button")].find(b => b.textContent === "Перейти к вопросу");
    expect(go).toBeDefined();
    act(() => go!.click());
    expect(close).toHaveBeenCalledTimes(1);
  } finally { act(() => root.unmount()); }
});

it("uses an inline warning with retry and hides pending readiness without blocking other sessions", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  HTMLDialogElement.prototype.showModal = vi.fn(function(this: HTMLDialogElement) { this.open = true; });
  HTMLDialogElement.prototype.close = vi.fn(function(this: HTMLDialogElement) { this.open = false; });
  const node = document.createElement("div"); document.body.append(node);
  const root = createRoot(node), retry = vi.fn(), close = vi.fn();
  const props = { label: "Base", pending: false, error: "Connection refused", onRetry: retry, onClose: close };
  try {
    act(() => root.render(createElement(ModelSelectionDialog, props)));
    expect(node.querySelector("dialog")?.open).toBe(true);
    expect(node.textContent).toContain("Модель остаётся в списке");
    expect(node.querySelector('[role="alert"]')?.textContent).toBe("Connection refused");
    act(() => [...node.querySelectorAll("button")].find(b => b.textContent === "Проверить снова")!.click());
    expect(retry).toHaveBeenCalledTimes(1);
    act(() => root.render(createElement(ModelSelectionDialog, { ...props, pending: true, error: "", progress: "Сжимаем историю предыдущей моделью" })));
    expect(node.textContent).toContain("Подготовка модели");
    expect(node.querySelector('dialog')?.hasAttribute('open')).toBe(true);
    expect(node.textContent).toContain('Скрыть');
    expect(HTMLDialogElement.prototype.showModal).not.toHaveBeenCalled();
    expect(node.querySelector('dialog')?.getAttribute('aria-modal')).toBe('false');
    expect(node.querySelector('[role="status"]')?.textContent).toContain("Сжимаем историю предыдущей моделью");
    expect(node.querySelector("button")?.disabled).toBe(false);
    const cancel = new Event("cancel", { cancelable: true });
    act(() => node.querySelector("dialog")!.dispatchEvent(cancel));
    expect(cancel.defaultPrevented).toBe(true);
    expect(close).toHaveBeenCalledTimes(1);
    act(() => root.render(createElement(ModelSelectionDialog, props)));
    act(() => node.querySelector("dialog")!.dispatchEvent(new Event("cancel", { cancelable: true })));
    expect(close).toHaveBeenCalledTimes(2);
  } finally { act(() => root.unmount()); }
});
