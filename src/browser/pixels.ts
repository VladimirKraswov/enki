import type { BrowserFrame } from "./view";

/** Two persistent layers. A decode may load while the older image stays visible. */
export class BrowserPixels {
  image?: HTMLImageElement;
  frame?: BrowserFrame;
  private back?: HTMLImageElement;
  private pending?: { frame: BrowserFrame; cancel(): void };
  private queued?: BrowserFrame;

  constructor(private host: HTMLElement, private painted: (frame: BrowserFrame) => void) {}

  clear() {
    this.pending?.cancel();
    this.pending = this.queued = this.frame = this.image = this.back = undefined;
    this.host.replaceChildren();
    this.host.style.removeProperty("width");
    this.host.style.removeProperty("height");
  }

  offer(frame: BrowserFrame) {
    if (!frame.image) return;
    if (this.pending) {
      if (this.pending.frame.image === frame.image) {
        this.pending.frame = frame;
        this.queued = undefined;
      } else this.queued = frame;
      return;
    }
    const sameImage = this.image && this.frame?.image === frame.image;
    if (sameImage && (this.frame?.revision === frame.revision || (this.image!.complete && this.image!.naturalWidth))) {
      this.present(this.image!, frame);
      return;
    }
    const img = (sameImage ? this.image : this.back) ?? this.createImage();
    let decoding = false;
    const entry = { frame, cancel: () => {
      img.removeEventListener("load", loaded);
      img.removeEventListener("error", failed);
    } };
    const finish = (ok: boolean) => {
      if (this.pending !== entry) return;
      entry.cancel();
      this.pending = undefined;
      const queued = this.queued;
      this.queued = undefined;
      // Skip material that became obsolete during decode, for example a tab
      // switch. In the same viewport the renderer can paint intermediate steps.
      if (ok && (!queued || (queued.pageId === entry.frame.pageId && queued.instanceId === entry.frame.instanceId)))
        this.present(img, entry.frame);
      if (queued) this.offer(queued);
    };
    const failed = () => finish(false);
    const loaded = () => {
      if (decoding) return;
      decoding = true;
      if (typeof img.decode === "function") void img.decode().then(() => finish(true), failed);
      else finish(true);
    };
    this.pending = entry;
    img.addEventListener("load", loaded);
    img.addEventListener("error", failed);
    if (!sameImage) img.src = `data:image/jpeg;base64,${frame.image}`;
    if (img.complete && img.naturalWidth && img.currentSrc === img.src) loaded();
  }

  private createImage() {
    const img = document.createElement("img");
    img.hidden = true;
    img.draggable = false;
    this.host.append(img);
    this.back = img;
    return img;
  }

  private present(img: HTMLImageElement, frame: BrowserFrame) {
    if (img !== this.image) {
      if (this.image) this.image.hidden = true;
      this.back = this.image;
      this.image = img;
      img.hidden = false;
    }
    const label = frame.title || "Страница Chromium";
    if (img.alt !== label) img.alt = label;
    // One remote CSS pixel is one panel CSS pixel, independently of the
    // JPEG's physical resolution and the container during a resize.
    if (frame.width && frame.height && (frame.width !== this.frame?.width || frame.height !== this.frame?.height)) {
      this.host.style.width = `${frame.width}px`;
      this.host.style.height = `${frame.height}px`;
    }
    this.frame = frame;
    this.painted(frame);
  }
}
