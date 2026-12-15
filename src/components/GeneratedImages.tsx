import { lazy, memo, Suspense, useEffect, useRef, useState } from "react";
import PosePreview, {validPose} from './PosePreview';
import MotionPreview from './MotionPreview';
import { motionClip, type GeneratedImage, type ImageResult } from "../images/results";
import { imageRatio, imageThumbnailBlob, useImageVisibility } from "../images/preview";
import { attachmentBlob, type AttachmentSource } from "../attachments/preview";
import { capabilityNative } from "../capabilities/integration";
import { AttachmentViewer } from "./AttachmentViewer";
import { Icon } from "./Icon";

const ImageStudio = lazy(() => import('./ImageStudio'));

async function loadGeneratedImage(file: AttachmentSource): Promise<Blob> {
  const url = await capabilityNative<string>("image_asset", { fileUrl: file.url });
  return attachmentBlob({ ...file, url }, false);
}

const loadMotion = (image:GeneratedImage)=>loadGeneratedImage({key:image.url,name:image.name,url:image.url,mime:'image/png'});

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
        {!!image.width && !!image.height && <small>{image.width} × {image.height}{image.alpha === true ? ' · α' : ''}</small>}
        <Icon name="expand" size={15} />
      </span>
    </button>
    {error && <button type="button" className="btn small" onClick={() => { thumbnail.current = null; setError(false); retry(value => value + 1); }}>Повторить загрузку миниатюры</button>}
  </div>;
});

export default memo(function GeneratedImages({ result, revision }: { result: ImageResult; revision?: ImageResult }) {
  const [opened,setOpened] = useState<string | null>(null);
  const [studio,setStudio] = useState<string | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const images = revision ? [...result.images,...revision.images] : result.images;
  const selected = images.find(item => item.url === studio);
  const animated = images.length>0 && images.every(motionClip);
  const review = (revision ?? result).review;
  const files = images.map(image => ({ key: image.url, name: image.name, mime: "image/png", url: image.url, width: image.width, height: image.height }));
  return <section className={`image-job-card generated-images${files.length > 1 ? " multi" : ""}`} aria-label="Созданные изображения">
    <header className="image-card-header"><span className="image-card-title">{files.length===1&&validPose(images[0]) ? 'Скелет · MoveNet' : animated ? `Анимация · ${files.length}` : revision ? 'Сравнение версий' : files.length === 1 ? 'Изображение' : `Изображения · ${files.length}`}</span>
      <span className="image-card-state"><Icon name="check" size={15} />Готово · PNG</span></header>
    {typeof review?.correction_reason==='string' && <p className="asset-reason"><strong>Причина правки · </strong>{review.correction_reason.slice(0,240)}</p>}
    <div className="generated-images-grid">{images.map((image,i) => <div key={image.url} className="asset-tile">
      {revision && <strong>{i<result.images.length ? '1 · Исходный вариант' : '2 · После правки'}</strong>}
      {validPose(image) ? <PosePreview image={image} load={loadMotion}/> : animated && image.clip ? <MotionPreview image={image} clip={image.clip} load={loadMotion} open={()=>setOpened(image.url)}/> : <Thumb image={image} onOpen={setOpened}/>}
      {typeof image.matte?.warning==='string' && <small className="asset-reason">{image.matte.warning.slice(0,160)}</small>}
      <div className="asset-actions">
        <button className="btn small" type="button" onClick={()=>setOpened(image.url)}>{animated ? 'Лента PNG' : 'Оригинал'}</button>
        {!animated && <button className="btn small" type="button" aria-haspopup="dialog" onClick={event=>{trigger.current=event.currentTarget; setStudio(image.url);}}>Студия PNG</button>}
      </div>
    </div>)}</div>
    {review && Number.isInteger(review.images_supplied) && <small className="asset-review">{review.images_supplied > 0 ? `Передано модели для проверки: ${review.images_supplied} из ${(revision ?? result).images.length}` : 'Без передачи пикселей на проверку'}</small>}
    <small className="generated-image-location" title=".enki/generated-images">{animated ? 'Ленты PNG сохранены в рабочей папке · Пуск — просмотр, стрелки — по кадрам' : 'PNG сохранены в рабочей папке · В студии: фон, цвет, размер и анимация'}</small>
    {selected && <Suspense fallback={<span role="status">Открываю студию…</span>}><ImageStudio key={selected.url} image={selected} close={()=>{setStudio(null); requestAnimationFrame(()=>trigger.current?.focus());}} load={()=>loadGeneratedImage({key:selected.url,name:selected.name,mime:'image/png',url:selected.url})}/></Suspense>}
    {opened && <AttachmentViewer files={files} initialKey={opened} loadBlob={loadGeneratedImage} generated onClose={() => setOpened(null)} />}
  </section>;
});
