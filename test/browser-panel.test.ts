// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
const fake = vi.hoisted(() => ({ invoke: vi.fn(), native: true, host: null as object | null,
  state: {} as any, monitorEvent: undefined as undefined | ((event: {payload:any}) => void), setUi: vi.fn(), setBrowserSettings: vi.fn(), setLayout: vi.fn() }));
vi.mock("../src/browser/integration", () => ({ browserNative: fake.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: async (_name: string, handler: (event: {payload:any}) => void) => {
  fake.monitorEvent = handler; return () => { fake.monitorEvent = undefined; };
} }));
vi.mock("../src/native/platform", () => ({ isNative: () => fake.native, platform: () => 'macos' }));
vi.mock("../src/state/store", () => ({ useAppState: () => fake.state, useAppSelector: (select: (state: any) => unknown) => select(fake.state), store: {
  get state() { return fake.state; }, engineIdFor: () => "opencode", currentHost: () => fake.host, setUi: fake.setUi, setBrowserSettings: fake.setBrowserSettings, setLayout: fake.setLayout,
} }));
import { attachmentDrafts, attachmentScope } from '../src/attachments/drafts';
import { BrowserPanel } from "../src/components/BrowserPanel";
import { BrowserPresence } from "../src/components/BrowserPresence";
import { openFileInput } from "../src/attachments/composerBridge";
let root: Root;
const frame = { scope: {directory:"/test",engine:"opencode",sessionID:"ses_test"}, scopeKey: "fixture-key", browserOpen: true, busy: false, tabs: [{ index: 0, title: "Real page", url: "https://example.com", active: true }],
  width: 1280, height: 800, image: "/9j/", url: "https://example.com", cursor: { x: 100, y: 50, owner: "agent", action: "browser_click", at: 1 } };
beforeEach(() => {
  vi.resetAllMocks(); vi.useFakeTimers(); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fake.native = true; fake.host = null; fake.monitorEvent = undefined;
  fake.state = { activeSessionId: "ses_test", directory: "/test", ui: {browserOpen:false,settingsOpen:false}, prefs: { workspaceKey:crypto.randomUUID(), endpoint: "http://127.0.0.1:4096", browser: { enabled: true } } };
  fake.invoke.mockImplementation(async command => command === "browser_view" ? frame : command === "browser_presence" ? { browserOpen: true, scope: frame.scope } : undefined);
  const node = document.createElement("div"); document.body.append(node); root = createRoot(node);
});
afterEach(() => { act(() => root.unmount()); document.body.innerHTML = ""; vi.useRealTimers(); vi.unstubAllGlobals(); });
const pointerClick = (node:HTMLElement, x:number, y:number) => {
  node.dispatchEvent(new MouseEvent("pointerdown", {clientX:x,clientY:y,button:0,bubbles:true,cancelable:true}));
  node.dispatchEvent(new MouseEvent("pointerup", {clientX:x,clientY:y,button:0,bubbles:true,cancelable:true}));
};
const mount = async (component = BrowserPanel) => { await act(async () => root.render(createElement(component))); };
it("projects only pixels and labels; close hides the panel without stopping the browser", async () => {
  await mount(); expect(document.querySelector("img")?.src).toBe("data:image/jpeg;base64,/9j/");
  expect(document.querySelector('[aria-label="Курсор агента"]')).not.toBeNull();
  expect(document.querySelector("iframe,webview")).toBeNull();
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Закрыть панель браузера"]')!.click());
  expect(fake.setUi).toHaveBeenCalledWith({ browserOpen: false });
  expect(fake.invoke.mock.calls.some(([name]) => name === "browser_stop")).toBe(false);
});
it('does not type or submit into the old field after a failed focus click', async () => {
  let reject!: (e:Error)=>void, first=true;
  fake.invoke.mockImplementation(async (name,{action}={})=>{
    if(name==='browser_view')return {...frame,pageId:'p',revision:1};
    if(name==='browser_input' && action==='click' && first){first=false;await new Promise<void>((_,no)=>{reject=no;});}
    return {applied:true};
  });
  await mount();const screen=document.querySelector<HTMLElement>('[role=application]')!,img=document.querySelector('img')!;
  vi.spyOn(img,'getBoundingClientRect').mockReturnValue({left:0,top:0,width:1280,height:800} as DOMRect);
  const key=(key:string)=>screen.dispatchEvent(new KeyboardEvent('keydown',{key,bubbles:true,cancelable:true}));
  const calls=()=>fake.invoke.mock.calls.filter(c=>c[0]==='browser_input').map(c=>c[1].action);
  await act(async()=>img.dispatchEvent(new Event('load')));
  await act(async()=>{pointerClick(screen,90,20);key('x');key('Enter');});
  await act(async()=>reject(new Error('Нажатие не подтверждено')));
  await act(async()=>key('y'));expect(calls()).toEqual(['click']);
  await act(async()=>pointerClick(screen,90,20));await act(async()=>key('z'));
  expect(calls()).toEqual(['click','click','text']);
});

it('lets a deliberate Tab recover after a refused click, then streams motion before release', async () => {
  const actions: string[] = [];
  fake.invoke.mockImplementation(async (name, payload) => {
    if (name === 'browser_view') return {...frame,pageId:'p',revision:1,geometryRevision:1,scrollRevision:0,imageKey:'a'.repeat(32)};
    if (name !== 'browser_input') return;
    const { action, args } = payload;
    actions.push(args.phase ?? args.key ?? action);
    if (action === 'click') throw Error('stale');
    return {applied:true};
  });
  await mount();
  const screen=document.querySelector<HTMLElement>('[role=application]')!,img=document.querySelector('img')!;
  vi.spyOn(img,'getBoundingClientRect').mockReturnValue({left:0,top:0,width:1280,height:800} as DOMRect);
  await act(async()=>img.dispatchEvent(new Event('load')));
  await act(async()=>pointerClick(screen,30,15));
  await act(async()=>screen.dispatchEvent(new KeyboardEvent('keydown',{key:'Tab',bubbles:true})));
  expect(actions).toEqual(['click','Tab']);
  const mouse=(type:string,x:number)=>screen.dispatchEvent(new MouseEvent(type,{clientX:x,clientY:90,buttons:1,bubbles:true}));
  await act(async()=>{ mouse('pointerdown',30);mouse('pointermove',54); });
  expect(actions.at(-1)).toBe('start');
  await act(async()=>mouse('pointermove',95));
  await act(async()=>mouse('pointerup',100));
  expect(actions.slice(-3)).toEqual(['start','move','end']);
});

it('shares only the painted image to the original draft, never a foreign chat or pending pixels', async () => {
  const add=vi.spyOn(attachmentDrafts,'add').mockResolvedValue(undefined);
  try {
    await mount();const button=[...document.querySelectorAll('button')].find(b=>b.textContent==='Кадр в чат')!;
    await act(async()=>button.click()); expect(add).not.toHaveBeenCalled();
    await act(async()=>document.querySelector('img')!.dispatchEvent(new Event('load')));
    fake.state.activeSessionId='other';await act(async()=>button.click());expect(add).not.toHaveBeenCalled();
    fake.state.activeSessionId='ses_test';await act(async()=>button.click());
    expect(add).toHaveBeenCalledTimes(1);const [scope,[file]]=add.mock.calls[0];
    expect(scope).toBe(attachmentScope(fake.state.prefs.workspaceKey,'/test','ses_test'));
    expect([file.name,file.type,file.size]).toEqual(['кадр-браузера.jpg','image/jpeg',3]);
    expect(fake.invoke.mock.calls.every(([name])=>name==='browser_view')).toBe(true);
  } finally {add.mockRestore();}
});

it("manual tab selection goes through the native validated gateway", async () => {
  await mount(); await act(async () => document.querySelector<HTMLButtonElement>('[role="tab"]')!.click());
  expect(fake.invoke).toHaveBeenCalledWith("browser_input", { action: "select", args: { index: 0, scopeKey: "fixture-key" } });
});
it("does not compete with an active agent tool", async () => {
  fake.invoke.mockResolvedValue({ ...frame, busy: true }); await mount();
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Новая вкладка браузера"]')!.click());
  expect(fake.invoke.mock.calls.some(([name]) => name === "browser_input")).toBe(false);
});
it.each(["remote", "web", "disabled"])("does not leak local frames or inputs on %s", async reason => {
  if (reason === "remote") fake.host = {};
  if (reason === "web") fake.native = false;
  if (reason === "disabled") fake.state.prefs.browser.enabled = false;
  await mount(); expect(fake.invoke).not.toHaveBeenCalled(); expect(document.querySelector("img")).toBeNull();
});
it("coalesces slow polling and cancels the next poll after unmount", async () => {
  let resolve!: (value: unknown) => void;
  fake.invoke.mockReturnValue(new Promise(r => { resolve = r; })); await mount();
  await act(async () => vi.advanceTimersByTimeAsync(5000)); expect(fake.invoke).toHaveBeenCalledOnce();
  await act(async () => resolve(frame));
  act(() => root.unmount()); root = createRoot(document.createElement("div"));
  await act(async () => vi.advanceTimersByTimeAsync(5000)); expect(fake.invoke).toHaveBeenCalledOnce();
});
// jsdom's visibility depends on its options; pin it so polling assertions mean something.
const visible = () => Object.defineProperty(document, "hidden", { configurable: true, get: () => false });
const views = () => fake.invoke.mock.calls.filter(([name]) => name === "browser_view").length;
it("pauses frame capture while a native file chooser is open and resumes after it closes", async () => {
  visible();
  try {
    await mount(); await act(async () => vi.advanceTimersByTimeAsync(600)); expect(views()).toBeGreaterThan(1);
    const input = document.createElement("input"); input.type = "file"; vi.spyOn(input, "click").mockImplementation(() => {});
    openFileInput(input);
    await act(async () => vi.advanceTimersByTimeAsync(800)); // a poll already in flight may still finish
    const during = views(); await act(async () => vi.advanceTimersByTimeAsync(3000)); expect(views()).toBe(during);
    input.dispatchEvent(new Event("cancel"));
    await act(async () => vi.advanceTimersByTimeAsync(1000)); expect(views()).toBeGreaterThan(during);
  } finally { delete (document as { hidden?: boolean }).hidden; }
});
it('stops polling while hidden and refreshes immediately on return', async () => {
  let hidden=false;
  Object.defineProperty(document,'hidden',{configurable:true,get:()=>hidden});
  try {
    await mount();
    hidden=true; document.dispatchEvent(new Event('visibilitychange'));
    await act(async()=>vi.advanceTimersByTimeAsync(3000));
    expect(views()).toBe(1);
    hidden=false;
    await act(async()=>document.dispatchEvent(new Event('visibilitychange')));
    expect(views()).toBe(2);
  } finally { delete (document as { hidden?: boolean }).hidden; }
});
it('reuses unchanged pixels, refreshes chrome, then discards pixels from the previous tab', async () => {
  visible();
  try {
    const first = { ...frame, pageId:'1', revision:1, instanceId:'instance', imageKey:'a'.repeat(32) };
    const {image: _image, ...delta} = first;
    let next: unknown = first;
    fake.invoke.mockImplementation(async command => command === 'browser_view' ? next : undefined);
    await mount();
    const image = document.querySelector('img');
    next = { ...delta, title:'New title', busy:true, imageUnchanged:true };
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(fake.invoke).toHaveBeenLastCalledWith('browser_view', {knownImage:first.imageKey});
    expect(document.querySelector('img')).toBe(image);
    expect(document.querySelector('footer [role="status"]')?.textContent).toContain('Агент действует');
    next = { ...first, revision:2, pageId:'2', image:'/9k/', imageKey:'b'.repeat(32) };
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(image?.isConnected).toBe(false);
    expect(document.querySelector('img')?.src).toMatch(/\/9k\/$/);
    next = { ...delta, revision:3, imageUnchanged:true };
    await act(async () => vi.advanceTimersByTimeAsync(1200));
    expect(fake.invoke).toHaveBeenLastCalledWith('browser_view', undefined);
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('Нет свежего кадра');
  } finally { delete (document as { hidden?: boolean }).hidden; }
});
it("does not overwrite an address the user is typing when the page URL changes", async () => {
  visible();
  try {
    await mount();
    const field = document.querySelector<HTMLInputElement>('[aria-label="Адрес браузера"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "https://typed.example");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    fake.invoke.mockImplementation(async command => command === "browser_view" ? { ...frame, url: "https://moved.example" } : undefined);
    await act(async () => vi.advanceTimersByTimeAsync(600));
    expect(views()).toBeGreaterThan(1); expect(field.value).toBe("https://typed.example");
  } finally { delete (document as { hidden?: boolean }).hidden; }
});
it("Shift+Tab leaves the page projection instead of being sent to the page", async () => {
  await mount();
  const screen = document.querySelector<HTMLElement>('[role="application"]')!;
  await act(async () => { screen.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true })); });
  await act(async () => { screen.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true })); });
  const keys = fake.invoke.mock.calls.filter(([name]) => name === "browser_input").map(([, payload]) => payload.args.key);
  expect(keys).toEqual(["Tab"]);
});
it("reveals once when the agent starts Chromium, not on every health tick", async () => {
  await mount(BrowserPresence); expect(fake.setUi).toHaveBeenCalledExactlyOnceWith({ browserOpen: true });
  await act(async () => vi.advanceTimersByTimeAsync(4500)); expect(fake.setUi).toHaveBeenCalledOnce();
  expect(fake.invoke.mock.calls.filter(([name]) => name === "browser_session")).toHaveLength(1);
});
it("reconciles a browser daemon that is still scoped to the previous chat", async () => {
  const previous = { ...frame.scope, sessionID: "ses_previous" };
  fake.invoke.mockImplementation(async command => command === "browser_presence"
    ? { browserOpen: true, scope: fake.invoke.mock.calls.filter(([name]) => name === "browser_session").length < 2 ? previous : frame.scope }
    : undefined);
  await mount(BrowserPresence);
  expect(fake.invoke.mock.calls.filter(([name]) => name === "browser_session")).toHaveLength(2);
  expect(fake.setUi).toHaveBeenCalledWith({ browserOpen: true });
});
it("selects the newly active chat when the browser panel follows a session switch", async () => {
  let selected = "ses_test";
  fake.invoke.mockImplementation(async (command, args) => {
    if (command === "browser_session") selected = args.sessionId;
    return command === "browser_presence" ? { browserOpen: true, scope: { ...frame.scope, sessionID: selected } } : undefined;
  });
  await mount(BrowserPresence);
  fake.state = { ...fake.state, activeSessionId: "ses_next" };
  await mount(BrowserPresence);
  expect(fake.invoke.mock.calls.filter(([name]) => name === "browser_session")).toEqual([
    ["browser_session", { directory: "/test", engine: "opencode", sessionId: "ses_test" }],
    ["browser_session", { directory: "/test", engine: "opencode", sessionId: "ses_next" }],
  ]);
});
it("ignores a presence response arriving after the selected chat changed", async () => {
  let finish!:(value:unknown)=>void;
  fake.invoke.mockImplementation(async command => command === "browser_presence"
    ? new Promise(resolve => { finish=resolve; }) : undefined);
  await mount(BrowserPresence);
  fake.state={...fake.state,activeSessionId:"ses_next"};
  await act(async()=>finish({browserOpen:true,scope:frame.scope}));
  expect(fake.setUi).not.toHaveBeenCalledWith({browserOpen:true});
});
it("drops queued old inputs and ignores their late error after a connection change",async()=>{
 let reject!:(reason:Error)=>void;
 fake.invoke.mockImplementation(async command=>command==="browser_view"?frame:command==="browser_input"?new Promise((_resolve,r)=>{reject=r;}):undefined);
 await mount();
 await act(async()=>document.querySelector<HTMLButtonElement>('[aria-label="Новая вкладка браузера"]')!.click());
 await act(async()=>document.querySelector<HTMLButtonElement>('[aria-label="Новая вкладка браузера"]')!.click());
 fake.state={...fake.state,prefs:{...fake.state.prefs,endpoint:"http://127.0.0.1:4097"}};await mount();
 await act(async()=>reject(new Error("OLD_CONNECTION_ERROR")));
 expect(document.body.textContent).not.toContain("OLD_CONNECTION_ERROR");
 expect(fake.invoke.mock.calls.filter(([name])=>name==="browser_input")).toHaveLength(1);
});

it("changes mode through the live gateway before persisting it", async () => {
  await mount();
  const field = document.querySelector<HTMLSelectElement>('[aria-label="Режим работы браузера"]')!;
  await act(async () => { field.value = "human"; field.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(fake.invoke).toHaveBeenCalledWith("browser_input", { action: "mode", args: { mode: "human", scopeKey: "fixture-key" } });
  expect(fake.setBrowserSettings).toHaveBeenCalledWith({ mode: "human" });
});
it("keeps the old preference when mode change fails", async () => {
  fake.invoke.mockImplementation(async command => { if (command === "browser_input") throw new Error("Mode unavailable"); return frame; });
  await mount();
  await act(async () => { const field = document.querySelector<HTMLSelectElement>('[aria-label="Режим работы браузера"]')!; field.value = "human"; field.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(fake.setBrowserSettings).not.toHaveBeenCalled(); expect(document.body.textContent).toContain("Mode unavailable");
});
it("opens a private Basic Auth form and submits through the native browser gateway", async () => {
  fake.invoke.mockImplementation(async (name, payload) => {
    if (name === 'browser_view') return frame;
    if (payload.action === 'navigate') return {navigationFailure:'http-auth-required',challengeId:'fixture-id'};
    if (payload.action === 'http-auth') return payload.args.password === 'wrong' ? {navigationFailure:'http-auth-rejected'} : {authenticated:true};
  });
  await mount();
  const address = document.querySelector<HTMLInputElement>('[aria-label="Адрес браузера"]')!;
  await act(async () => address.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true})));
  const form = document.querySelector<HTMLFormElement>('form[aria-label="Вход на сайт"]')!;
  expect(form.closest('dialog')?.textContent).toContain('https://example.com');
  expect(form.closest('dialog')?.getAttribute('aria-labelledby')).toBeTruthy();
  const username = form.querySelector<HTMLInputElement>('[name="username"]')!;
  username.value = 'admin';
  const password = form.querySelector<HTMLInputElement>('[name="password"]')!;
  for (const field of [address, username, password]) {
    expect(field.getAttribute('autocapitalize')).toBe('none');
    expect(field.getAttribute('autocorrect')).toBe('off');
    expect(field.getAttribute('spellcheck')).toBe('false');
  }
  expect(password.type).toBe('password');
  await act(async () => [...form.querySelectorAll('button')].find(button => button.textContent === 'Показать')!.click());
  expect(password.type).toBe('text');
  password.value = 'wrong';
  await act(async () => form.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true})));
  expect(password.type).toBe('password');
  expect(password.value).toBe('');
  expect(username.value).toBe('admin');
  expect(form.querySelector('[role="alert"]')?.textContent).toContain('не принят');
  password.value = 'test-only';
  await act(async () => form.dispatchEvent(new Event('submit',{bubbles:true,cancelable:true})));
  expect(fake.invoke).toHaveBeenCalledWith('browser_input',{action:'http-auth',args:{scopeKey:'fixture-key',id:'fixture-id',username:'admin',password:'test-only'}});
  expect(password.value).toBe('');
  expect(document.querySelector('form[aria-label="Вход на сайт"]')).toBeNull();
});

it("debounces resize and keeps Enter and tab controls usable while the page is waiting for a frame", async () => {
  let resize!: ResizeObserverCallback;
  vi.stubGlobal("ResizeObserver", class { constructor(fn: ResizeObserverCallback) { resize = fn; } observe() {} disconnect() {} });
  visible();
  try {
    await mount();
    await act(async () => { resize([{ contentRect: { width: 720, height: 500 } } as ResizeObserverEntry], {} as ResizeObserver); resize([{ contentRect: { width: 640, height: 480 } } as ResizeObserverEntry], {} as ResizeObserver); });
    expect(document.body.textContent).toContain("Подстраиваю");
    const field = document.querySelector<HTMLInputElement>('[aria-label="Адрес браузера"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, 'https://example.test/next');
      field.dispatchEvent(new Event('input', { bubbles:true }));
      field.dispatchEvent(new KeyboardEvent('keydown', {key:'Enter', bubbles:true, cancelable:true}));
    });
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label^="Закрыть вкладку"]')!.click());
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Новая вкладка браузера"]')!.click());
    expect(fake.invoke.mock.calls.filter(([name]) => name === 'browser_input').map(([,args]) => args.action)).toEqual(['navigate','close','new']);
    expect(fake.invoke).toHaveBeenCalledWith('browser_input', {action:'navigate',args:expect.objectContaining({url:'https://example.test/next',scopeKey:'fixture-key'})});
    await act(async () => vi.advanceTimersByTimeAsync(210));
    expect(fake.invoke).toHaveBeenCalledWith("browser_input", { action: "resize", args: { width: 640, height: 480, scopeKey: "fixture-key" } });
    expect(document.body.textContent).toContain("Подстраиваю");
    fake.invoke.mockImplementation(async command => command === "browser_view" ? { ...frame, width: 640, height: 480 } : undefined);
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(document.body.textContent).not.toContain("Подстраиваю");
    expect(document.querySelector<HTMLButtonElement>('[aria-label="Новая вкладка браузера"]')!.disabled).toBe(false);
  } finally { delete (document as { hidden?: boolean }).hidden; }
});

it('unlocks usable controls after a rejected viewport resize without retrying it', async () => {
  let resize!: ResizeObserverCallback;
  vi.stubGlobal('ResizeObserver', class { constructor(callback: ResizeObserverCallback) { resize=callback; } observe() {} disconnect() {} });
  fake.invoke.mockImplementation(async (name,args) => {
    if(name==='browser_view') return frame;
    if(args.action==='resize') throw new Error('resize rejected');
  });
  visible();
  try {
    await mount();
    await act(async()=>resize([{contentRect:{width:640,height:480}} as ResizeObserverEntry],{} as ResizeObserver));
    await act(async()=>vi.advanceTimersByTimeAsync(750));
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('Не удалось изменить размер');
    expect(document.querySelector<HTMLButtonElement>('[aria-label="Новая вкладка браузера"]')?.disabled).toBe(false);
    expect(fake.invoke.mock.calls.filter(([name,args])=>name==='browser_input'&&args.action==='resize')).toHaveLength(1);
  } finally { delete (document as { hidden?: boolean }).hidden; }
});
it('keeps the projection at the painted CSS dimensions and cancels a gesture when its origin moves', async () => {
  const snapshot = { ...frame, pageId: 'page', revision: 1 };
  fake.invoke.mockImplementation(async name => name === 'browser_view' ? snapshot : undefined);
  await mount();
  const img = document.querySelector<HTMLImageElement>('.browser-pixels img')!;
  const screen = document.querySelector<HTMLElement>('.browser-screen')!;
  let left = 0;
  img.getBoundingClientRect = () => ({ left, top: 0, width: 1280, height: 800 }) as DOMRect;
  await act(async () => img.dispatchEvent(new Event('load')));
  expect(img.parentElement?.style.width).toBe('1280px');
  expect(img.parentElement?.style.height).toBe('800px');
  await act(async () => {
    screen.dispatchEvent(new MouseEvent('pointerdown', { clientX: 100, clientY: 80, button: 0, bubbles: true }));
    left = 50;
    screen.dispatchEvent(new MouseEvent('pointerup', { clientX: 100, clientY: 80, button: 0, bubbles: true }));
  });
  expect(fake.invoke.mock.calls.some(([name]) => name === 'browser_input')).toBe(false);
});

it("waits for the changed frame to paint before accepting another click", async () => {
  const original = { ...frame, pageId: "page", revision: 1, imageKey: 'a'.repeat(32) };
  fake.invoke.mockImplementation(async command => command === "browser_view" ? original : undefined);
  visible();
  try {
    await mount();
    const img = document.querySelector<HTMLImageElement>("img")!;
    vi.spyOn(img, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, width: 640, height: 400 } as DOMRect);
    const screen = document.querySelector<HTMLElement>('[role="application"]')!;
    await act(async () => pointerClick(screen,100,50));
    expect(fake.invoke.mock.calls.some(([name]) => name === "browser_input")).toBe(false);
    await act(async () => img.dispatchEvent(new Event("load")));
    const next = { ...original, revision: 2, width: 640, height: 480, image: "/9k/", imageKey: 'b'.repeat(32) };
    fake.invoke.mockImplementation(async command => command === "browser_view" ? next : undefined);
    await act(async () => vi.advanceTimersByTimeAsync(300));
    await act(async () => pointerClick(screen,100,50));
    expect(fake.invoke.mock.calls.some(([name]) => name === "browser_input")).toBe(false);
    const fresh = document.querySelector<HTMLImageElement>('img[hidden]')!;
    vi.spyOn(fresh, 'getBoundingClientRect').mockReturnValue({ left: 0, top: 0, width: 640, height: 480 } as DOMRect);
    await act(async () => fresh.dispatchEvent(new Event('load')));
    await act(async () => pointerClick(screen,100,50));
    expect(fake.invoke).toHaveBeenCalledWith("browser_input", { action: "click", args: { x: 100, y: 50, scopeKey: "fixture-key", expected: { pageId: "page", revision: 2, url: original.url, width: 640, height: 480, imageKey: next.imageKey } } });
  } finally { delete (document as { hidden?: boolean }).hidden; }
});

it.each([false,true])("uses bounded four idle or six active visible captures per second (busy=%s)", async busy => {
  visible(); fake.invoke.mockImplementation(async command => command === "browser_view" ? {...frame,busy} : undefined);
  try { await mount(); await act(async () => vi.advanceTimersByTimeAsync(1000)); expect(views()).toBe(busy ? 7 : 5); }
  finally { delete (document as {hidden?:boolean}).hidden; }
});

it("a visible native monitor does not auto-reveal a competing browser panel",async()=>{
  fake.invoke.mockResolvedValue({browserOpen:true,monitorOpen:true,scope:frame.scope});
  await mount(BrowserPresence);expect(fake.setUi).not.toHaveBeenCalledWith({browserOpen:true});
});
it("restoring the monitor respects unsaved settings rather than forcibly closing them",async()=>{
  fake.state.ui.settingsOpen=true;fake.invoke.mockResolvedValue({browserOpen:true,monitorOpen:true});
  await mount(BrowserPresence);expect(fake.monitorEvent).toBeTypeOf("function");
  await act(async()=>fake.monitorEvent!({payload:{mode:"panel",scope:frame.scope}}));
  expect(fake.setUi).toHaveBeenCalledWith({browserOpen:true});
  expect(fake.setUi).not.toHaveBeenCalledWith(expect.objectContaining({settingsOpen:false}));
});
it("remote scope hides the observer and cannot be reopened by its stale restore event",async()=>{
  fake.host={};await mount(BrowserPresence);
  expect(fake.invoke).toHaveBeenCalledWith("browser_session",{directory:null,engine:null,sessionId:null});
  await act(async()=>fake.monitorEvent!({payload:{mode:"panel",scope:frame.scope}}));
  expect(fake.setUi).not.toHaveBeenCalledWith({browserOpen:true});
  expect(fake.invoke.mock.calls.some(([name])=>name==="browser_presence"||name==="browser_view")).toBe(false);
});
it("detaching keeps the panel on failure and never issues browser_stop",async()=>{
  await mount();fake.invoke.mockRejectedValueOnce(new Error("fixture"));
  await act(async()=>document.querySelector<HTMLButtonElement>('[aria-label="Вынести браузер в окно наблюдения"]')!.click());
  expect(fake.invoke).toHaveBeenCalledWith("browser_monitor",{action:"detach",scopeKey:"fixture-key"});
  expect(fake.setUi).not.toHaveBeenCalledWith({browserOpen:false});
  expect(document.querySelector('[role=alert]')?.textContent).toContain("остаётся в панели");
  expect(fake.invoke.mock.calls.some(([name])=>name==="browser_stop")).toBe(false);
});
it("allows passive detaching during agent work without attempting page input",async()=>{
  fake.invoke.mockImplementation(async name=>name==="browser_view"?{...frame,busy:true}:undefined);
  await mount();await act(async()=>document.querySelector<HTMLButtonElement>('[aria-label="Вынести браузер в окно наблюдения"]')!.click());
  expect(fake.invoke).toHaveBeenCalledWith("browser_monitor",{action:"detach",scopeKey:"fixture-key"});
  expect(fake.setUi).toHaveBeenCalledWith({browserOpen:false});
  expect(fake.invoke.mock.calls.some(([name])=>name==="browser_input")).toBe(false);
});

it("blocks stale manual clicks immediately after wheel until a newer frame is decoded", async () => {
  visible();
  try {
    let revision=10;
    fake.invoke.mockImplementation(async command => command === "browser_view" ? {...frame,pageId:"p",revision} : undefined);
    await mount();
    const screen=document.querySelector<HTMLElement>('[role="application"]')!;
    const img=document.querySelector<HTMLImageElement>('img')!;
    img.getBoundingClientRect=()=>({left:0,top:0,width:640,height:400} as DOMRect);
    await act(async()=>img.dispatchEvent(new Event("load")));
    await act(async()=>screen.dispatchEvent(new WheelEvent("wheel",{deltaY:200,bubbles:true,cancelable:true})));
    expect(document.body.textContent).toContain("Обновляю после прокрутки");
    await act(async()=>pointerClick(screen,100,100));
    expect(fake.invoke.mock.calls.filter(c=>c[0]==="browser_input").map(c=>c[1].action)).toEqual(["wheel"]);
    revision=11;
    await act(async()=>vi.advanceTimersByTimeAsync(600));
    // New pixels must be decoded, not merely received.
    await act(async()=>pointerClick(screen,100,100));
    expect(fake.invoke.mock.calls.filter(c=>c[0]==="browser_input")).toHaveLength(1);
    await act(async()=>img.dispatchEvent(new Event("load")));
    await act(async()=>pointerClick(screen,100,100));
    expect(fake.invoke.mock.calls.filter(c=>c[0]==="browser_input").map(c=>c[1].action)).toEqual(["wheel","click"]);
  } finally { delete (document as {hidden?:boolean}).hidden; }
});

it("coalesces a wheel burst and accepts keyboard input while frame delivery is held", async () => {
  visible();
  try {
    let hold = false;
    const pending = new Promise(() => {});
    const current = { ...frame, pageId: "p", revision: 1, geometryRevision: 1, scrollRevision: 0 };
    fake.invoke.mockImplementation(async command => command === "browser_view" ? (hold ? pending : current) : undefined);
    await mount();
    const screen = document.querySelector<HTMLElement>('[role="application"]')!;
    await act(async () => document.querySelector("img")!.dispatchEvent(new Event("load")));
    hold = true;
    document.querySelector('img')!.getBoundingClientRect=()=>({left:200,top:100,width:640,height:400} as DOMRect);
    await act(async () => {
      for (let i = 0; i < 6; i++) screen.dispatchEvent(new WheelEvent("wheel", {clientX:520,clientY:230,deltaY:40,bubbles:true,cancelable:true}));
      screen.dispatchEvent(new KeyboardEvent("keydown", {key:"a",bubbles:true,cancelable:true}));
      await vi.advanceTimersByTimeAsync(80);
    });
    const actions = fake.invoke.mock.calls.filter(([name]) => name === "browser_input").map(([, value]) => value);
    expect(actions.map(action => action.action)).toEqual(["wheel", "text"]);
    expect(actions[0].args.dy).toBe(240);
    expect(actions[0].args).toMatchObject({x:640,y:260});
    expect(actions[1].args.text).toBe("a");
    expect(screen.classList.contains("stale")).toBe(false);
  } finally { delete (document as {hidden?:boolean}).hidden; }
});

it("drops the pending scroll when a restarted daemon reuses a page number", async () => {
  visible();
  try {
    let current = { ...frame, pageId:"1", revision:9, instanceId:"old", geometryRevision:1, scrollRevision:8 };
    fake.invoke.mockImplementation(async command => command === "browser_view" ? current : undefined);
    await mount();
    const screen = document.querySelector<HTMLElement>('[role="application"]')!;
    await act(async () => document.querySelector("img")!.dispatchEvent(new Event("load")));
    document.querySelector('img')!.getBoundingClientRect=()=>({left:0,top:0,width:1280,height:800} as DOMRect);
    await act(async () => screen.dispatchEvent(new WheelEvent("wheel", {deltaY:40,bubbles:true,cancelable:true})));
    expect(document.body.textContent).toContain("Обновляю после прокрутки");
    current = { ...current, instanceId:"new", revision:1, scrollRevision:0 };
    await act(async () => vi.advanceTimersByTimeAsync(400));
    await act(async () => document.querySelector("img")!.dispatchEvent(new Event("load")));
    expect(document.body.textContent).not.toContain("Обновляю после прокрутки");
    expect(document.querySelector<HTMLButtonElement>('[aria-label="Новая вкладка браузера"]')!.disabled).toBe(false);
  } finally { delete (document as {hidden?:boolean}).hidden; }
});

it("keeps the painted pixels until the new image loads and drops an older page response", async () => {
  visible();
  try {
    let current = { ...frame, pageId:"p", revision:10 };
    fake.invoke.mockImplementation(async command => command === "browser_view" ? current : undefined);
    await mount();
    const first = document.querySelector<HTMLImageElement>("img")!;
    await act(async () => first.dispatchEvent(new Event("load")));
    const src = first.src;
    current = { ...current, revision:11, image:"/9k/" };
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(first.isConnected).toBe(true);
    expect(first.src).toBe(src);
    expect(first.hidden).toBe(false);
    const replacement = [...document.querySelectorAll<HTMLImageElement>("img")].find(img => img !== first)!;
    expect(replacement.hidden).toBe(true);
    await act(async () => replacement.dispatchEvent(new Event("load")));
    expect(replacement.hidden).toBe(false);
    expect(first.hidden).toBe(true);
    current = { ...current, pageId:"previous", revision:9, image:"YQ==" };
    await act(async () => vi.advanceTimersByTimeAsync(600));
    expect(replacement.src).toContain("/9k/");
    expect(replacement.hidden).toBe(false);
    expect([...document.querySelectorAll<HTMLImageElement>("img")].some(img => img.src.includes("YQ=="))).toBe(false);
  } finally { delete (document as {hidden?:boolean}).hidden; }
});
it("unlocks after scroll at a page edge even when fresh JPEG bytes are unchanged", async () => {
  visible();
  try {
    let revision=20;
    fake.invoke.mockImplementation(async command=>command==="browser_view"?{...frame,pageId:"p",revision}:undefined);
    await mount();const img=document.querySelector<HTMLImageElement>('img')!;
    Object.defineProperty(img,"complete",{value:true});Object.defineProperty(img,"naturalWidth",{value:1280});
    img.decode=vi.fn(async()=>undefined);
    img.getBoundingClientRect=()=>({left:0,top:0,width:1280,height:800} as DOMRect);
    await act(async()=>img.dispatchEvent(new Event("load")));
    const screen=document.querySelector<HTMLElement>('[role="application"]')!;
    await act(async()=>screen.dispatchEvent(new WheelEvent("wheel",{deltaY:200,bubbles:true,cancelable:true})));
    expect(document.body.textContent).toContain("Обновляю после прокрутки");revision=21;
    await act(async()=>vi.advanceTimersByTimeAsync(600));
    expect(img.decode).toHaveBeenCalled();expect(document.body.textContent).not.toContain("Обновляю после прокрутки");
  }finally{delete(document as {hidden?:boolean}).hidden;}
});

it("foreign and legacy browser frames are never shown in the selected chat",async()=>{
 fake.invoke.mockResolvedValue({...frame,scope:{...frame.scope,sessionID:"other"}});await mount();expect(document.querySelector("img")).toBeNull();
 fake.state={...fake.state,activeSessionId:"other"};await mount();expect(document.querySelector("img")).not.toBeNull();
 fake.state={...fake.state,activeSessionId:"empty"};await mount();expect(document.querySelector("img")).toBeNull();
 fake.invoke.mockResolvedValue({...frame,scope:undefined});await act(async()=>vi.advanceTimersByTimeAsync(600));expect(document.querySelector("img")).toBeNull();
});

it("allows narrowing with pointer capture and persists once, restoring width on remount", async () => {
  fake.state.prefs.layout = { browserWidth: 600 };
  fake.setLayout.mockImplementation(patch => Object.assign(fake.state.prefs.layout, patch));
  await mount();
  const pane = document.querySelector<HTMLElement>(".browser-panel")!;
  vi.spyOn(pane, "getBoundingClientRect").mockReturnValue({ width: 600 } as DOMRect);
  const handle = document.querySelector<HTMLElement>('[aria-label="Ширина браузерной панели"]')!;
  handle.setPointerCapture = vi.fn(); handle.hasPointerCapture = () => true; handle.releasePointerCapture = vi.fn();
  const pointer = (name: string, x: number) => handle.dispatchEvent(new MouseEvent(name, {bubbles:true,clientX:x,button:0}));
  act(() => { pointer("pointerdown", 400); pointer("pointermove", 700); });
  expect(pane.style.getPropertyValue("--browser-panel-width")).toBe("300px");
  expect(fake.setLayout).not.toHaveBeenCalled();
  act(() => pointer("pointerup", 700));
  expect(fake.setLayout).toHaveBeenCalledExactlyOnceWith({browserWidth:300});
  act(() => root.unmount()); root = createRoot(document.querySelector("#test-root") || document.body.appendChild(document.createElement("div")));
  await act(async () => root.render(createElement(BrowserPanel)));
  expect(document.querySelector<HTMLElement>(".browser-panel")!.style.getPropertyValue("--browser-panel-width")).toBe("300px");
});
it("cancels width drag without changing saved preference and supports keyboard narrowing", async () => {
  fake.state.prefs.layout = { browserWidth: 420 };
  await mount();
  const pane = document.querySelector<HTMLElement>(".browser-panel")!;
  const handle = document.querySelector<HTMLElement>('[aria-label="Ширина браузерной панели"]')!;
  handle.setPointerCapture = vi.fn();
  act(() => {
    handle.dispatchEvent(new MouseEvent("pointerdown", {bubbles:true,clientX:400,button:0}));
    handle.dispatchEvent(new MouseEvent("pointermove", {bubbles:true,clientX:900}));
    handle.dispatchEvent(new Event("pointercancel", {bubbles:true}));
  });
  expect(fake.setLayout).not.toHaveBeenCalled();
  expect(pane.style.getPropertyValue("--browser-panel-width")).toBe("420px");
  act(() => handle.dispatchEvent(new KeyboardEvent("keydown", {bubbles:true,key:"Home"})));
  expect(fake.setLayout).toHaveBeenCalledWith({browserWidth:280});
});

it("defers page reflow until pointer release and ignores callbacks from the disconnected observer", async () => {
  const callbacks: ResizeObserverCallback[] = [];
  vi.stubGlobal("ResizeObserver", class { constructor(fn: ResizeObserverCallback) { callbacks.push(fn); } observe() {} disconnect() {} });
  await mount();
  const handle = document.querySelector<HTMLElement>('[aria-label="Ширина браузерной панели"]')!;
  handle.setPointerCapture = vi.fn(); handle.hasPointerCapture = () => false;
  const notify = (callback: ResizeObserverCallback, width: number) => callback([{contentRect:{width,height:500}} as ResizeObserverEntry], {} as ResizeObserver);
  act(() => handle.dispatchEvent(new MouseEvent("pointerdown", {bubbles:true,clientX:400,button:0})));
  await act(async () => { notify(callbacks[0], 700); await vi.advanceTimersByTimeAsync(500); });
  expect(fake.invoke.mock.calls.filter(([name,payload]) => name === "browser_input" && payload.action === "resize")).toHaveLength(0);
  act(() => handle.dispatchEvent(new MouseEvent("pointerup", {bubbles:true,clientX:400,button:0})));
  await act(async () => { notify(callbacks.at(-1)!, 320); await vi.advanceTimersByTimeAsync(200); });
  expect(fake.invoke).toHaveBeenCalledWith("browser_input", {action:"resize",args:{width:320,height:500,scopeKey:"fixture-key"}});
});

it("projects one atomic selection gesture and refreshes immediately after input", async () => {
  visible();
  try {
    fake.invoke.mockImplementation(async command => command === "browser_view" ? {...frame,pageId:"p",revision:1} : undefined);
    await mount();
    const img=document.querySelector<HTMLImageElement>("img")!, screen=document.querySelector<HTMLElement>('[role="application"]')!;
    img.getBoundingClientRect=()=>({left:0,top:0,width:640,height:400} as DOMRect);
    await act(async()=>img.dispatchEvent(new Event("load")));
    const before=views();
    await act(async()=>{
      screen.dispatchEvent(new MouseEvent("pointerdown",{clientX:10,clientY:20,button:0,bubbles:true}));
      screen.dispatchEvent(new MouseEvent("pointerup",{clientX:100,clientY:20,button:0,bubbles:true}));
    });
    expect(fake.invoke).toHaveBeenCalledWith("browser_input", expect.objectContaining({action:"drag",args:expect.objectContaining({x:20,y:40,endX:200,endY:40,expected:expect.objectContaining({pageId:"p"})})}));
    expect(views()).toBeGreaterThan(before);
    fake.invoke.mockClear();
    await act(async()=>{
      screen.dispatchEvent(new MouseEvent("pointerdown",{clientX:10,clientY:20,button:0,bubbles:true}));
      screen.dispatchEvent(new Event("pointercancel",{bubbles:true}));
      screen.dispatchEvent(new MouseEvent("pointerup",{clientX:100,clientY:20,button:0,bubbles:true}));
    });
    expect(fake.invoke).not.toHaveBeenCalled();
  } finally { delete (document as {hidden?:boolean}).hidden; }
});

it("copies selected page text with Cmd+C through the scoped gateway", async()=>{
  const writeText=vi.fn(async()=>{});
  Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText}});
  fake.invoke.mockImplementation(async(command,payload)=>command==='browser_view'?{...frame,pageId:'p',revision:1}:payload?.action==='copy'?{text:'Selected fixture'}:undefined);
  await mount();
  const screen=document.querySelector<HTMLElement>('[role="application"]')!;
  await act(async()=>screen.dispatchEvent(new KeyboardEvent('keydown',{key:'c',metaKey:true,bubbles:true,cancelable:true})));
  expect(fake.invoke).toHaveBeenCalledWith('browser_input',expect.objectContaining({action:'copy',args:expect.objectContaining({scopeKey:'fixture-key',expected:expect.objectContaining({pageId:'p'})})}));
  expect(writeText).toHaveBeenCalledWith('Selected fixture');
  delete (navigator as {clipboard?:Clipboard}).clipboard;
});
it("keeps an open browser panel through a transient health failure instead of hiding and revealing it", async () => {
  await mount(BrowserPresence);
  expect(fake.setUi).toHaveBeenCalledExactlyOnceWith({browserOpen:true});
  fake.state.ui.browserOpen = true;
  fake.invoke.mockImplementation(async command => command === "browser_presence" ? { running:false, browserOpen:false } : undefined);
  await act(async()=>vi.advanceTimersByTimeAsync(4500));
  expect(fake.setUi).toHaveBeenCalledOnce();
  fake.invoke.mockImplementation(async command => command === "browser_presence" ? { running:true, browserOpen:true, scope:frame.scope } : undefined);
  await act(async()=>vi.advanceTimersByTimeAsync(1500));
  expect(fake.setUi).toHaveBeenCalledOnce();
  expect(fake.invoke.mock.calls.filter(([name])=>name==="browser_session")).toHaveLength(1);
});

it('can dismiss beforeunload while reload is still waiting for that decision',async()=>{
  let finish!:()=>void, pending=false;
  fake.invoke.mockImplementation(async(command,payload)=>{
    if(command==='browser_view')return {...frame,pageId:'p',instanceId:'i',revision:1,busy:pending,
      blocked:pending?{kind:'dialog',type:'beforeunload',id:'a'.repeat(32)}:null};
    if(payload.action==='reload') {pending=true;await new Promise<void>(resolve=>{finish=resolve;});}
    if(payload.action==='dialog'){pending=false;finish();}
  });
  await mount();
  await act(async()=>document.querySelector<HTMLButtonElement>('[aria-label="Обновить страницу"]')!.click());
  await act(async()=>vi.advanceTimersByTimeAsync(260));
  const cancel=[...document.querySelectorAll<HTMLButtonElement>('.browser-dialog button')].at(-1)!;
  expect(cancel.disabled).toBe(false);
  await act(async()=>cancel.click());
  expect(fake.invoke).toHaveBeenCalledWith('browser_input',{action:'dialog',args:expect.objectContaining({accept:false,expected:expect.objectContaining({dialogId:'a'.repeat(32),pageId:'p'})})});
  expect(document.querySelector('.browser-dialog')).toBeNull();
});

it("lets the owner answer a blocking page dialog from the panel", async () => {
  fake.invoke.mockImplementation(async command => command === "browser_view"
    ? { ...frame, blocked: { kind: "dialog", type: "confirm" } } : command === "browser_presence" ? { browserOpen: true, scope: frame.scope } : undefined);
  await mount();
  const group = document.querySelector('[aria-label="Страница ждёт ответа на диалог"]')!;
  expect(group).not.toBeNull();
  expect(document.body.textContent).toContain("Страница ждёт подтверждения");
  const reject = [...group.querySelectorAll("button")].find(b => b.textContent === "Отклонить")!;
  await act(async () => reject.click());
  const call = fake.invoke.mock.calls.find(([name, args]) => name === "browser_input" && args?.action === "dialog");
  expect(call?.[1]?.args).toMatchObject({ accept: false, scopeKey: "fixture-key" });
});

it("explains an unanswered page instead of looking frozen", async () => {
  fake.invoke.mockImplementation(async command => command === "browser_view"
    ? { ...frame, stale: true, staleReason: "capture" } : command === "browser_presence" ? { browserOpen: true, scope: frame.scope } : undefined);
  await mount();
  expect(document.body.textContent).toContain("Страница не отвечает — показан последний кадр");
  expect(document.querySelector("img")).not.toBeNull();
});
