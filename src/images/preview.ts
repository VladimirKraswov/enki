import { useEffect, useState, type RefObject } from "react";

export function imageRatio(width?: number, height?: number): string {
  return Number.isFinite(width) && Number.isFinite(height) && width! > 0 && height! > 0
    && width! / height! >= 1 / 8 && width! / height! <= 8 ? `${width} / ${height}` : "1 / 1";
}

let observer: IntersectionObserver | undefined;
const visibility = new WeakMap<Element, (visible: boolean) => void>();

export function useImageVisibility(ref: RefObject<HTMLElement | null>): boolean {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    if (typeof IntersectionObserver === "undefined") { setVisible(true); return; }
    observer ??= new IntersectionObserver(entries => {
      for (const entry of entries) visibility.get(entry.target)?.(entry.isIntersecting);
    }, { rootMargin: "160px" });
    visibility.set(element, setVisible);
    observer.observe(element);
    return () => { observer?.unobserve(element); visibility.delete(element); };
  }, [ref]);
  return visible;
}

async function scale(blob: Blob): Promise<Blob> {
  const bitmap = typeof createImageBitmap === "function" ? await createImageBitmap(blob) : undefined;
  const url = bitmap ? undefined : URL.createObjectURL(blob);
  try {
    const image = bitmap ?? new Image();
    if (image instanceof HTMLImageElement && url) { image.src = url; await image.decode(); }
    const scale = Math.min(1, 320 / Math.max(image.width, image.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(image.width * scale));
    canvas.height = Math.max(1, Math.round(image.height * scale));
    const context = canvas.getContext("2d");
    if (!context) throw Error("Не удалось подготовить превью.");
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return await new Promise<Blob>((resolve, reject) => canvas.toBlob(
      value => value ? resolve(value) : reject(Error("Не удалось подготовить превью.")), "image/webp", 0.8));
  } finally {
    bitmap?.close();
    if (url) URL.revokeObjectURL(url);
  }
}

let thumbnailQueue = Promise.resolve();

/** Only one full image is fetched and decoded for thumbnails at a time. */
export function imageThumbnailBlob(load: () => Promise<Blob>, signal: AbortSignal): Promise<Blob | null> {
  const task = thumbnailQueue.then(async () => {
    if (signal.aborted) return null;
    const blob = await load();
    return signal.aborted ? null : scale(blob);
  });
  thumbnailQueue = task.then(() => {}, () => {});
  return task;
}
