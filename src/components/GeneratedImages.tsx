import { memo, useEffect, useRef, useState } from "react";
import type { GeneratedImage, ImageResult } from "../images/results";
import { imageRatio, imageThumbnailBlob, useImageVisibility } from "../images/preview";
import { attachmentBlob, type AttachmentSource } from "../attachments/preview";
import { capabilityNative } from "../capabilities/integration";
import { AttachmentViewer } from "./AttachmentViewer";

async function loadGeneratedImage(file: AttachmentSource): Promise<Blob> {
  const url = await capabilityNative<string>("image_asset", { fileUrl: file.url });
  return attachmentBlob({ ...file, url }, false);
}

const Thumb = memo(function Thumb({ image, onOpen }: { image: GeneratedImage; onOpen: (url: string) => void }) {
  const [src,setSrc] = useState(""), [error, setError] = useState(false), [attempt, retry] = useState(0);
  const button = useRef<HTMLButtonElement>(null), thumbnail = useRef<Blob | null>(null);
  const visible = useImageVisibility(button);
  useEffect(() => {
    setSrc("");
    if (!visible) return;
    const controller = new AbortController();
    let url: string | undefined;
    const load = () => loadGeneratedImage({ key: image.url, name: image.name, mime: "image/png", url: image.url });
    void (thumbnail.current ? Promise.resolve(thumbnail.current) : imageThumbnailBlob(load, controller.signal)).then(blob => {
      if (!blob || controller.signal.aborted) return;
      thumbnail.current = blob;
      url = URL.createObjectURL(blob);
      setSrc(url);
    }).catch(() => { if (!controller.signal.aborted) setError(true); });
    return () => { controller.abort(); if (url) URL.revokeObjectURL(url); };
  }, [visible, image.url, image.name, attempt]);
  return <div className="generated-image-item">
    <button ref={button} className="generated-image-preview" onClick={() => onOpen(image.url)} aria-label={`Открыть ${image.name}`}>
      <span className="generated-image-frame" style={{ aspectRatio: imageRatio(image.width, image.height) }}>
        {visible && src && !error ? <img loading="lazy" decoding="async" src={src} alt="" onError={() => setError(true)} />
          : <span>{error ? "Не удалось загрузить превью" : "Загрузка…"}</span>}
      </span>
      <small>{image.name}</small>
    </button>
    {error && <button type="button" className="btn small" onClick={() => { thumbnail.current = null; setError(false); retry(value => value + 1); }}>Повторить</button>}
  </div>;
});

export default memo(function GeneratedImages({ result }: { result: ImageResult }) {
  const [opened,setOpened] = useState<string | null>(null);
  const files = result.images.map(image => ({ key: image.url, name: image.name, mime: "image/png", url: image.url, width: image.width, height: image.height }));
  return <div className="generated-images" aria-label="Созданные изображения">
    <div className="generated-images-grid">{result.images.map(image => <Thumb key={image.url} image={image} onOpen={setOpened}/>)}</div>
    <small>PNG сохранены в рабочей папке агента: .enki/generated-images</small>
    {opened && <AttachmentViewer files={files} initialKey={opened} loadBlob={loadGeneratedImage} onClose={() => setOpened(null)} />}
  </div>;
});
