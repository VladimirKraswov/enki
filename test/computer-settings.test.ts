// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const f = vi.hoisted(() => ({ state: {} as any, invoke: vi.fn(), save: vi.fn(), refresh: vi.fn(), connect: vi.fn(), owner: vi.fn() }));
vi.mock("../src/state/store", () => ({ useAppState: () => f.state, store: {
  get state() { return f.state; }, currentHost: () => null, mcpServerStatuses: () => [], mcpConnectionError: () => null,
  capabilitiesCommitted: f.refresh, connectCurrentMcp: f.connect, markComputerOwner: f.owner,
} }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: f.invoke }));
vi.mock("../src/native/platform", () => ({ platform: () => "macos" }));
vi.mock("../src/components/SettingHelp", () => ({ SettingHelp: () => null }));
vi.mock("../src/capabilities/integration", () => ({ invalidateCapabilities: vi.fn() }));
vi.mock("../src/capabilities/reserved", () => ({ COMPUTER_SERVER: { id: "cua-desktop" }, reservedServerEnabled: async () => true, setReservedServer: f.save }));
import { ComputerSettings } from "../src/components/ComputerSettings";
let root: Root;
const status = { installed: true, enabled: true, version: "0.73.0", displayInfo:{displays:[{display_id:"1",built_in:true,primary:false},{display_id:"2",built_in:false,primary:true},{display_id:"3",built_in:false,primary:false}]}, permissions: { accessibility: true, screen_recording: true } };
beforeEach(async () => {
  vi.clearAllMocks(); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); (window as any).__TAURI_INTERNALS__ = {};
  f.state = { prefs: { endpoint: "http://127.0.0.1:43123" }, activeSessionId: "same-chat", directory: "/work/a", statuses: {}, activityStatuses: {} };
  f.invoke.mockImplementation(async name => name === "computer_status" ? status : true);
  f.save.mockResolvedValue({}); f.refresh.mockResolvedValue({ reopened: 1, pending: 0 });
  f.connect.mockResolvedValue({ tools: ["mesh_cua_desktop_check_permissions"] });
  const el = document.createElement("div"); document.body.append(el); root = createRoot(el);
  await act(async () => root.render(createElement(ComputerSettings)));
});
afterEach(() => { act(() => root.unmount()); document.body.innerHTML = ""; delete (window as any).__TAURI_INTERNALS__; vi.unstubAllGlobals(); });
async function connect() { await act(async () => [...document.querySelectorAll("button")].find(b => b.textContent === "Подключить")!.click()); }

it("checks the bridge before registry refresh and confirms tools in the same chat", async () => {
  await connect();
  expect(f.invoke).toHaveBeenCalledWith("shared_install", { nodeProgram: null });
  expect(f.invoke.mock.calls.some(([name]) => name === "computer_set_policy")).toBe(false);
  expect(f.save.mock.invocationCallOrder[0]).toBeGreaterThan(f.invoke.mock.invocationCallOrder[1]);
  expect(f.refresh).toHaveBeenCalledWith(null);
  expect(f.connect).toHaveBeenCalledWith("cua-desktop", "same-chat", "/work/a");
  expect(document.body.textContent).toContain("Подключено к текущему чату · 1 инструментов");
});
it("changes desktop capability only through the explicit owner checkbox and refreshes tools", async () => {
  let fullAccess = false;
  f.invoke.mockImplementation(async (name, args) => {
    if (name === "computer_set_policy") { fullAccess = args.fullAccess; return { fullAccess }; }
    if (name === "computer_status") return { ...status, fullAccess };
  });
  const checkbox=document.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  expect(checkbox.checked).toBe(false);
  expect(document.body.textContent).toContain("3 · встроенных: 1 · дополнительных: 2");
  expect(document.body.textContent).toContain("свой временный виртуальный экран");
  await act(async () => checkbox.click());
  expect(f.invoke).toHaveBeenCalledWith("computer_set_policy",{fullAccess:true});
  expect(f.refresh).toHaveBeenCalledWith(null);
  expect(checkbox.checked).toBe(true);
  expect(document.body.textContent).toContain("Подтверждения инструментов и защита macOS сохраняются");
  await act(async () => checkbox.click());
  expect(f.invoke).toHaveBeenCalledWith("computer_set_policy",{fullAccess:false});
  expect(checkbox.checked).toBe(false);
  expect(document.body.textContent).toContain("заблокированы сразу");
});
it("reports a policy-write failure without changing the checkbox or tools", async () => {
  f.invoke.mockImplementation(async name=>{if(name==="computer_set_policy")throw new Error("fixture write denied");return status;});
  await act(async()=>document.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
  expect(document.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked).toBe(false);
  expect(f.refresh).not.toHaveBeenCalled();
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("fixture write denied");
});
it("surfaces a bridge failure without pretending connection succeeded", async () => {
  f.invoke.mockImplementation(async name => { if (name === "shared_install") throw new Error("Не удалось установить мост MCP"); return status; });
  await connect(); expect(f.save).not.toHaveBeenCalled(); expect(f.connect).not.toHaveBeenCalled();
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("Не удалось установить мост MCP");
});
it("does not report success until the worker acknowledges tools", async () => {
  f.connect.mockRejectedValue(new Error("Мост MCP не установлен"));
  await connect(); expect(document.body.textContent).not.toContain("Подключено к текущему чату");
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("Мост MCP не установлен");
  expect(f.invoke).not.toHaveBeenCalledWith("computer_set_enabled", { enabled: false });
});
