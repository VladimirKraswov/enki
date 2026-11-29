// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { AttachmentViewer } from "../src/components/AttachmentViewer";

vi.mock("../src/state/store", () => ({
  useAppSelector: (select: (s: unknown) => unknown) => select({ prefs: { endpoint: "local" }, directory: "/test", activeSessionId: "s" }),
  store: { currentHost: () => null },
}));

it("bounds gallery nodes and releases the selected blob and restores focus on cancel", async () => {
  const source = document.createElement("button"), node = document.createElement("div");
  document.body.append(source, node); source.focus();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const revoke = vi.fn();
  vi.stubGlobal("URL", { createObjectURL: () => "blob:fixture", revokeObjectURL: revoke });
  const previousShow = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, "showModal");
  const previousClose = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, "close");
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: { configurable:true, value(this:HTMLDialogElement) { this.toggleAttribute("open", true); this.querySelector("button")?.focus(); } },
    close: { configurable:true, value(this:HTMLDialogElement) { this.removeAttribute("open"); } },
  });
  const root = createRoot(node);
  const files = Array.from({length: 120}, (_, i) => ({key: String(i), name: `Image ${i}`, mime:"image/png"}));
  const loadBlob = vi.fn(async () => new Blob(["fixture"], {type:"image/png"}));
  try {
    await act(async () => root.render(createElement(AttachmentViewer, {
      files, initialKey:"79", loadBlob, onClose: () => root.render(null),
    })));
    expect(document.querySelectorAll(".attachment-gallery-item")).toHaveLength(40);
    expect(document.querySelector(".attachment-gallery-item[aria-pressed=true]")?.textContent).toContain("Image 79");
    expect(loadBlob).toHaveBeenCalledOnce();
    const dialog = document.querySelector("dialog")!;
    expect(dialog.querySelector("img")?.getAttribute("alt")).toBe("Image 79");
    await act(async () => dialog.dispatchEvent(new Event("cancel", {bubbles:true,cancelable:true})));
    expect(document.querySelector("dialog")).toBeNull();
    expect(revoke).toHaveBeenCalledWith("blob:fixture");
    expect(document.activeElement).toBe(source);
  } finally {
    await act(async () => root.unmount());
    if (previousShow) Object.defineProperty(HTMLDialogElement.prototype, "showModal", previousShow);
    else Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
    if (previousClose) Object.defineProperty(HTMLDialogElement.prototype, "close", previousClose);
    else Reflect.deleteProperty(HTMLDialogElement.prototype, "close");
    vi.unstubAllGlobals();
    source.remove(); node.remove();
  }
});
