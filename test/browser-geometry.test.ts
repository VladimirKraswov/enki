import { expect, it, vi } from "vitest";
import { createView } from "../src-tauri/resources/browser/view.mjs";

function fixture() {
  let size = { width: 1280, height: 800 };
  const context: any = { on: vi.fn(), pages: () => [page] };
  const page: any = { isClosed: () => false, context: () => context, url: () => "http://fixture/", title: async () => "Fixture", on: vi.fn(),
    viewportSize: () => size, setViewportSize: async (next: typeof size) => { size = next; }, screenshot: vi.fn(async () => Buffer.from("fixture")),
  };
  const client = { callTool: vi.fn(async () => ({ content: [] })) };
  const view = createView(async () => context);
  const observe = async (args: object = { scale: "css" }) => {
    const params = { name: "browser_take_screenshot", arguments: args };
    await view.before(client, params); await view.after(client, params, { content: [] });
  };
  return { context, page, view, client, observe };
}
const click = { name: "browser_mouse_click_xy", arguments: { x: 100, y: 50 } };
it("refuses stale geometry before sending the click to the official backend", async () => {
  const f = fixture(); await f.observe(); await f.view.resize(640, 480);
  f.client.callTool.mockClear();
  await expect(f.view.before(f.client, click)).rejects.toMatchObject({ recovery: "geometry" });
  expect(f.client.callTool).not.toHaveBeenCalled();
  await f.observe(); await expect(f.view.before(f.client, click)).resolves.toBeUndefined();
});
it("a different client and shared manual input each require a new observation", async () => {
  const f = fixture(); await f.observe();
  const other = { callTool: vi.fn() };
  await expect(f.view.before(other, click)).rejects.toMatchObject({ recovery: "geometry" });
  f.view.changed();
  await expect(f.view.before(f.client, click)).rejects.toMatchObject({ recovery: "geometry" });
});
it("full-page/device screenshots and out-of-viewport points cannot authorize XY input", async () => {
  const f = fixture();
  for (const args of [{ scale: "css", fullPage: true }, { scale: "device" }]) {
    await f.observe(args); await expect(f.view.before(f.client, click)).rejects.toMatchObject({ recovery: "geometry" });
  }
  await f.observe();
  await expect(f.view.before(f.client, { ...click, arguments: { x: 1280, y: 50 } })).rejects.toMatchObject({ recovery: "geometry" });
});
it("human mode enforces mouse and keyboard while fast mode retains semantic operations", async () => {
  const f = fixture(); f.view.setMode("human");
  for (const name of ["browser_click", "browser_fill_form", "browser_type", "browser_select_option", "browser_evaluate", "browser_run_code"])
    await expect(f.view.before(f.client, { name, arguments: {} })).rejects.toMatchObject({ recovery: "mode" });
  await expect(f.view.before(f.client, { name: "browser_keyboard_type", arguments: { text: "test" } })).resolves.toBeUndefined(); f.view.failed();
  f.view.setMode("fast");
  await expect(f.view.before(f.client, { name: "browser_click", arguments: {} })).resolves.toBeUndefined();
});
it("never publishes pre-resize pixels as a post-resize frame", async () => {
  const f = fixture(); await f.view.page();
  let release!: (buffer: Buffer) => void;
  f.page.screenshot.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const pending = f.view.frame(f.context);
  await f.view.resize(640, 480); release(Buffer.from("old pixels"));
  await expect(pending).rejects.toMatchObject({ frameChanged: true });
  const current = await f.view.frame(f.context); expect(current.width).toBe(640); expect(current.height).toBe(480);
});

it("manual scroll invalidates both old panel pixels and agent coordinates without replay", async () => {
  const f=fixture();await f.observe();
  const old=await f.view.frame(f.context);
  await f.view.before(f.client,{name:"browser_mouse_wheel",arguments:{deltaY:200}},"user");
  await f.view.after(f.client,{name:"browser_mouse_wheel"},{content:[]});
  const fresh=await f.view.frame(f.context);expect(fresh.revision).toBeGreaterThan(old.revision);
  expect(()=>f.view.assertCurrent(old)).toThrow("Page changed");
  await expect(f.view.before(f.client,click)).rejects.toMatchObject({recovery:"geometry"});
  await f.observe();await expect(f.view.before(f.client,click)).resolves.toBeUndefined();
});
it("a scroll during capture cannot publish old pixels as fresh", async () => {
  const f=fixture();await f.observe();
  let release!: (buffer:Buffer)=>void;
  f.page.screenshot.mockImplementationOnce(()=>new Promise(resolve=>{release=resolve;}));
  const pending=f.view.frame(f.context);
  await f.view.before(f.client,{name:"browser_mouse_wheel",arguments:{deltaY:200}},"user");
  f.view.failed();release(Buffer.from("old pixels"));
  await expect(pending).rejects.toMatchObject({frameChanged:true});
});

it('keeps the last image marked stale when a typing burst overtakes a screenshot', async () => {
  const f=fixture();await f.view.page();
  const initial=await f.view.frame(f.context);
  f.page.keyboard={insertText:vi.fn()};
  let release!: (buffer:Buffer)=>void;
  f.page.screenshot.mockImplementationOnce(()=>new Promise(resolve=>{release=resolve;}));
  const pending=f.view.frame(f.context);
  await f.view.manual('desktop/type',{text:'Tes',expected:initial});
  release(Buffer.from('obsolete'));
  expect(await pending).toMatchObject({image:initial.image,stale:true,staleReason:'paint'});
  await f.view.manual('desktop/type',{text:'t',expected:initial});
  expect(f.page.keyboard.insertText.mock.calls).toEqual([['Tes'],['t']]);
  expect((await f.view.frame(f.context)).revision).toBeGreaterThan(initial.revision);
});

it('targeted agent wheel requires fresh CSS pixels and a complete in-bounds point',async()=>{
  const f=fixture();await f.observe();f.page.mouse={move:vi.fn()};
  const wheel={name:'browser_mouse_wheel',arguments:{x:300,y:210,deltaY:80}};
  await expect(f.view.before(f.client,{...wheel,arguments:{x:30,deltaY:80}})).rejects.toMatchObject({recovery:'geometry'});
  await expect(f.view.before(f.client,{...wheel,arguments:{x:30,y:800,deltaY:80}})).rejects.toMatchObject({recovery:'geometry'});
  await f.view.before(f.client,wheel);await f.view.after(f.client,wheel,{content:[]});
  await expect(f.view.before(f.client,wheel)).rejects.toMatchObject({recovery:'geometry'});
  expect(f.page.mouse.move.mock.calls).toEqual([[300,210]]);
});

it("manual wheel batches retain their target while clicks still require the scrolled pixels", async () => {
  const f = fixture();
  f.page.mouse = { wheel: vi.fn() };
  const initial = await f.view.frame(f.context);
  await f.view.manual("desktop/wheel", { dy: 80 });
  expect(() => f.view.assertCurrent(initial, "desktop/wheel")).not.toThrow();
  expect(() => f.view.assertCurrent(initial, "desktop/click")).toThrow("Page changed");
  await f.view.resize(640, 480);
  expect(() => f.view.assertCurrent(initial, "desktop/wheel")).toThrow("Page changed");
});

it("a warm cast keeps its actual scroll revision and avoids a screenshot while awaiting a paint", async () => {
  const f = fixture();
  let emit!: (event: { data: string; sessionId: number }) => void;
  f.context.newCDPSession = async () => ({ send: vi.fn(async () => {}), detach: vi.fn(), on: (name: string, listener: typeof emit) => {
    if (name === "Page.screencastFrame") emit = listener;
  } });
  f.page.mouse = { wheel: vi.fn() };
  await f.view.frame(f.context);
  emit({ data: "Zml4dHVyZTE=", sessionId: 1 });
  const initial = await f.view.frame(f.context);
  f.page.screenshot.mockClear();
  await f.view.manual("desktop/wheel", { dy: 80 });
  const held = await f.view.frame(f.context);
  expect(held.image).toBe(initial.image);
  expect(held.revision).toBe(initial.revision);
  expect(held.stale).toBe(true);
  expect(f.page.screenshot).not.toHaveBeenCalled();
  emit({ data: "Zml4dHVyZTI=", sessionId: 2 });
  const fresh = await f.view.frame(f.context);
  expect(fresh.revision).toBeGreaterThan(initial.revision);
  expect(fresh.image).not.toBe(initial.image);
});

it("shows progress from a cast paint captured between two wheel actions without authorizing a click", async () => {
  const f = fixture();
  const epoch = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(epoch);
  try {
    let emit!: (event: { data: string; sessionId: number; metadata: { timestamp: number } }) => void;
    f.context.newCDPSession = async () => ({ send: vi.fn(async () => {}), detach: vi.fn(), on: (name: string, listener: typeof emit) => {
      if (name === "Page.screencastFrame") emit = listener;
    } });
    f.page.mouse = { wheel: vi.fn() };
    const first = await f.view.frame(f.context);
    await f.view.manual("desktop/wheel", { dy: 80 });
    clock.mockReturnValue(epoch + 25);
    const second = await f.view.manual("desktop/wheel", { dy: 80 });
    emit({ data: "Zml4dHVyZTI=", sessionId: 2, metadata: { timestamp: (epoch + 10) / 1000 } });
    const intermediate = await f.view.frame(f.context);
    expect(intermediate.image).not.toBe(first.image);
    expect(intermediate.revision).toBe(second.revision! - 1);
    expect(intermediate.stale).toBe(true);
    expect(() => f.view.assertCurrent(intermediate, "desktop/click")).toThrow("Page changed");
    expect(() => f.view.assertCurrent(intermediate, "desktop/wheel")).not.toThrow();
  } finally { clock.mockRestore(); }
});

it("a failed capture for a different tab cannot reuse pixels from the previous tab", async () => {
  const f = fixture();
  const second = { ...f.page, url: () => "http://other/", screenshot: vi.fn(async () => { throw Error("unavailable"); }) };
  await f.view.page();
  f.context.pages = () => [f.page, second];
  const initial = await f.view.frame(f.context);
  const other = initial.tabs.find(tab => tab.url === "http://other/")!;
  expect(other.id).not.toBe(initial.pageId);
  await expect(f.view.frame(f.context, other.id)).rejects.toThrow("unavailable");
});

it("a passive tab navigation does not invalidate the coordinates of the active tab", async () => {
  const f = fixture();
  const mainFrame = {};
  const other = { ...f.page, url: () => "http://background/", on: vi.fn(), mainFrame: () => mainFrame };
  await f.view.page();
  f.context.pages = () => [f.page, other];
  const initial = await f.view.frame(f.context);
  await f.view.frame(f.context, initial.tabs.find(tab => !tab.active)!.id);
  other.on.mock.calls.find(([name]) => name === "framenavigated")![1](mainFrame);
  expect(f.view.state().revision).toBeGreaterThan(initial.revision!);
  expect(() => f.view.assertCurrent(initial, "desktop/click")).not.toThrow();
});

it("does not reuse a warm old URL while projecting a completed navigation", async () => {
  const f = fixture();
  let url = "http://fixture/";
  const main = {};
  f.page.url = () => url; f.page.mainFrame = () => main;
  let emit!: (event: { data: string; sessionId: number }) => void;
  f.context.newCDPSession = async () => ({ send: vi.fn(async () => {}), detach: vi.fn(), on: (name:string, listener: typeof emit) => {
    if (name === "Page.screencastFrame") emit = listener;
  } });
  await f.view.frame(f.context);
  emit({ data: "Zml4dHVyZTE=", sessionId: 1 });
  await f.view.frame(f.context);
  url = "http://fixture/next";
  f.page.on.mock.calls.find(([name]: [string]) => name === "framenavigated")[1](main);
  f.page.screenshot.mockResolvedValueOnce(Buffer.from("new page"));
  const next = await f.view.frame(f.context);
  expect(next.url).toBe(url);
  expect(next.image).toBe(Buffer.from("new page").toString("base64"));
});
it("continuous manual keyboard entry retains the panel revision", async () => {
  const f=fixture();await f.observe();const old=await f.view.frame(f.context);
  await f.view.before(f.client,{name:"browser_keyboard_type",arguments:{text:"a"}},"user");f.view.failed();
  expect(()=>f.view.assertCurrent(old)).not.toThrow();
});

it("propagates cancellation into initial context/tab attachment and does not synchronize after abort", async () => {
  const f=fixture(), stop=new AbortController();
  f.client.callTool.mockImplementationOnce(async()=>{stop.abort();return {content:[]};});
  await expect(f.view.before(f.client,{name:"browser_snapshot",arguments:{}},"agent",stop.signal)).rejects.toBeDefined();
  expect(f.client.callTool).toHaveBeenCalledOnce();
  expect(f.client.callTool.mock.calls[0][2]).toMatchObject({signal:stop.signal,timeout:10000});
});

it("manual drag releases the mouse even if movement fails, and invalidates agent observations", async()=>{
  const f=fixture();
  f.page.mouse={move:vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("movement failed")),down:vi.fn(),up:vi.fn()};
  await f.observe();
  const expected = await f.view.frame(f.context);
  await expect(f.view.manual("desktop/drag",{x:10,y:10,endX:100,endY:10,expected})).rejects.toThrow("movement failed");
  expect(f.page.mouse.up).toHaveBeenCalledOnce();
  await expect(f.view.before(f.client,click)).rejects.toMatchObject({recovery:"geometry"});
});
it("manual input refuses coordinates outside the actual viewport without moving the mouse",async()=>{
  const f=fixture();f.page.mouse={click:vi.fn(),move:vi.fn()};
  await expect(f.view.manual("desktop/click",{x:1280,y:10})).rejects.toThrow("Invalid pointer");
  await expect(f.view.manual("desktop/drag",{x:10,y:10,endX:-1,endY:10})).rejects.toThrow("Invalid pointer");
  await expect(f.view.manual("desktop/click",{x:10,y:10})).rejects.toThrow("Page changed");
  expect(f.page.mouse.click).not.toHaveBeenCalled();expect(f.page.mouse.move).not.toHaveBeenCalled();
});
