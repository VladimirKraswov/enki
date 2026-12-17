// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
const fake = vi.hoisted(() => ({ invoke: vi.fn(), granted: false }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: fake.invoke }));
vi.mock("../src/native/platform", () => ({ isNative: () => true, platform: () => "macos" }));
vi.mock("../src/state/activity", () => ({ hasActiveSessions: () => false }));
vi.mock("../src/state/store", () => ({ store: { getSnapshot: () => ({ ui: { sending: false } }) } }));
import { PermissionRuntime } from "../src/components/PermissionCenter";
let root: Root;
beforeEach(() => {
  vi.useFakeTimers(); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  localStorage.clear(); fake.granted = false;
  fake.invoke.mockImplementation(async (command: string) => {
    if (command === "system_permissions_status") return { platform: "macos", version: "fixture", screen_recording: true, accessibility: fake.granted, microphone: null, full_disk_access: null };
    if (command === "system_permission_request") return { service: "accessibility", granted: false, needs_settings: true };
  });
  const node = document.createElement("div"); document.body.append(node); root = createRoot(node);
});
afterEach(() => { act(() => root.unmount()); document.body.innerHTML = ""; vi.useRealTimers(); vi.unstubAllGlobals(); vi.clearAllMocks(); });
async function launch() {
  await act(async () => root.render(createElement(PermissionRuntime)));
  await act(async () => { await vi.advanceTimersByTimeAsync(1200); });
}
it.each(["fixture", "older-version"])("requests a missing Accessibility grant once, including previously checked version %s, without resetting TCC", async (seen) => {
  localStorage.setItem("enki.permissions.checked-version", seen);
  await launch();
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(fake.invoke.mock.calls.map(([c])=>c)).toEqual(['system_permissions_status']);
  await act(async()=>document.querySelector<HTMLButtonElement>('.permission-reminder button')!.click());
  expect(document.body.textContent).toContain("Управление устройством и доступ к данным");
  expect(fake.invoke.mock.calls.some(([c])=>c==='system_permission_request')).toBe(false);
  await act(async()=>document.querySelector<HTMLButtonElement>('.permission-missing button')!.click());
  expect(document.body.textContent).not.toContain("Перезапустить Enki");
  expect(fake.invoke.mock.calls.filter(([c]) => c === "system_permission_request")).toEqual([
    ["system_permission_request", { service: "accessibility", rebind: false }],
  ]);
  expect(fake.invoke.mock.calls.some(([c])=>c==='system_permissions_open_settings')).toBe(false);
  await act(async()=>Array.from(document.querySelectorAll('button')).find(b=>b.textContent?.trim()==='Настройки')!.click());
  expect(fake.invoke).toHaveBeenCalledWith("system_permissions_open_settings", { url: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility" });
  fake.granted = true;
  await act(async () => window.dispatchEvent(new Event("focus")));
  const row = document.querySelector(".permission-row:nth-child(2)")!;
  expect(row.textContent).toContain("Разрешено");
  expect(row.textContent).not.toContain("Запросить");
  expect(fake.invoke.mock.calls.filter(([c]) => c === "system_permission_request")).toHaveLength(1);
});
it('removes a stale reminder on focus without opening a system dialog', async()=>{
  await launch();
  expect(document.querySelector('.permission-reminder')).not.toBeNull();
  fake.granted=true;
  await act(async()=>window.dispatchEvent(new Event('focus')));
  expect(document.querySelector('.permission-reminder')).toBeNull();
  expect(fake.invoke.mock.calls.map(([c])=>c)).toEqual(['system_permissions_status','system_permissions_status']);
});
it("does not prompt or reset a granted permission even after an update", async () => {
  fake.granted = true;
  await launch();
  expect(fake.invoke.mock.calls.filter(([c]) => c === "system_permission_request")).toHaveLength(0);
  expect(document.querySelector('[role="dialog"], .permission-reminder')).toBeNull();
});
it("does not open the center for granted permissions on the same version", async () => {
  fake.granted = true; localStorage.setItem("enki.permissions.checked-version", "fixture");
  await launch(); expect(document.querySelector('[role="dialog"]')).toBeNull();
});
