import { memo, useEffect, useRef, useState } from "react";
import type { GeneratedImage, ImageResult } from "../images/results";
import { imageRatio, imageThumbnailBlob, useImageVisibility } from "../images/preview";
import { attachmentBlob, type AttachmentSource } from "../attachments/preview";
import { capabilityNative } from "../capabilities/integration";
import { AttachmentViewer } from "./AttachmentViewer";
import { Icon } from "./Icon";

async function loadGeneratedImage(file: AttachmentSource): Promise<Blob> {
  const url = await capabilityNative<string>("image_asset", { fileUrl: file.url });
  return attachmentBlob({ ...file, url }, false);
}

const Thumb = memo(function Thumb({ image, onOpen }: { image: GeneratedImage; onOpen: (url: string) => void }) {
  const [src,setSrc] = useState(""), [decoded, setDecoded] = useState(""), [error, setError] = useState(false), [attempt, retry] = useState(0);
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
  const ready = !!src && decoded === src;
  return <div className="generated-image-item">
    <button type="button" ref={button} className="generated-image-preview" onClick={() => onOpen(image.url)} aria-label={`Открыть ${image.name}`}>
      <span className="generated-image-frame image-canvas" style={{ aspectRatio: imageRatio(image.width, image.height) }}>
        {error ? <span className="generated-image-error">Не удалось загрузить миниатюру</span> : <>
          {!ready && visible && <span className="image-skeleton-shimmer" aria-hidden />}
          {visible && src && <img className={ready ? "ready" : ""} decoding="async" src={src} alt="" onLoad={() => setDecoded(src)} onError={() => setError(true)} />}
        </>}
      </span>
      <span className="generated-image-meta"><span>{image.name}</span>
        {!!image.width && !!image.height && <small>{image.width} × {image.height}</small>}
        <Icon name="expand" size={15} />
      </span>
    </button>
    {error && <button type="button" className="btn small" onClick={() => { thumbnail.current = null; setError(false); retry(value => value + 1); }}>Повторить загрузку миниатюры</button>}
  </div>;
});

export default memo(function GeneratedImages({ result }: { result: ImageResult }) {
  const [opened,setOpened] = useState<string | null>(null);
  const files = result.images.map(image => ({ key: image.url, name: image.name, mime: "image/png", url: image.url, width: image.width, height: image.height }));
  return <section className={`image-job-card generated-images${files.length > 1 ? " multi" : ""}`} aria-label="Созданные изображения">
    <header className="image-card-header"><span className="image-card-title">{files.length === 1 ? "Изображение" : `Изображения · ${files.length}`}</span>
      <span className="image-card-state"><Icon name="check" size={15} />Готово</span></header>
    <div className="generated-images-grid">{result.images.map(image => <Thumb key={image.url} image={image} onOpen={setOpened}/>)}</div>
    <small className="generated-image-location" title=".enki/generated-images">PNG сохранены в рабочей папке</small>
    {opened && <AttachmentViewer files={files} initialKey={opened} loadBlob={loadGeneratedImage} generated onClose={() => setOpened(null)} />}
  </section>;
});
