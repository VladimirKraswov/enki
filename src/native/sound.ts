// Play bundled assets and files explicitly selected by the user. Uploaded bytes
// live in the current WebView profile and play through its existing blob CSP.
export type SoundEvent = "complete" | "attention" | "error" | "timer";

export const SOUND_EVENTS: { id: SoundEvent; label: string }[] = [
  { id: "complete", label: "Задача завершена" },
  { id: "attention", label: "Нужен ваш ответ" },
  { id: "error", label: "Ошибка / прерывание" },
  { id: "timer", label: "Сработал таймер" },
];

/** Bundled sounds, shipped in public/sounds and served as plain assets. */
export const BUNDLED_SOUNDS: { id: string; label: string; url: string }[] = [
  { id: "complete", label: "Готово (мягкий)", url: "/sounds/complete.wav" },
  { id: "attention", label: "Внимание (два удара)", url: "/sounds/attention.wav" },
  { id: "error", label: "Ошибка (нисходящий)", url: "/sounds/error.wav" },
  { id: "timer", label: "Таймер (нарастающий)", url: "/sounds/timer.wav" },
];

let audio: HTMLAudioElement | null = null;
let objectUrl: string | undefined;
let playback = 0;
const UPLOAD = "upload:";
const MAX_SOUND_BYTES = 2 * 1024 * 1024;
const SOUND_TYPES = new Map([
  [".wav", "audio/wav"], [".mp3", "audio/mpeg"], [".ogg", "audio/ogg"],
  [".m4a", "audio/mp4"], [".aac", "audio/aac"], [".flac", "audio/flac"],
]);
export const SOUND_FILE_ACCEPT = [...SOUND_TYPES.keys()].join(",");

/** Map a saved assignment to a bundled URL or a slot in the local audio store. */
export function resolveEventSound(sounds: Partial<Record<string, string>> | undefined, event: SoundEvent): string | null {
  const assignment = sounds?.[event] ?? event;
  if (assignment.startsWith(UPLOAD)) return `${UPLOAD}${event}`;
  const bundled = BUNDLED_SOUNDS.find(s => s.id === assignment);
  return bundled ? bundled.url : null;
}

async function audioStorage<T>(mode: IDBTransactionMode, operation: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("enki-notification-sounds", 1);
    request.onupgradeneeded = () => { request.result.createObjectStore("sounds"); };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction("sounds", mode);
      const request = operation(tx.objectStore("sounds"));
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = () => reject(tx.error ?? new Error("Не удалось сохранить или прочитать файл звука."));
    });
  } finally { db.close(); }
}

export async function saveEventSoundFile(event: SoundEvent, file: File): Promise<string> {
  const extension = /\.[^.]+$/.exec(file.name)?.[0].toLowerCase();
  const type = extension && SOUND_TYPES.get(extension);
  if (!type) throw new Error("Формат звукового файла не поддерживается.");
  if (!file.size || file.size > MAX_SOUND_BYTES) throw new Error("Выберите звуковой файл размером до 2 МБ.");
  await audioStorage("readwrite", store => store.put(new Blob([file], { type }), event));
  return `${UPLOAD}${file.name}`;
}

export async function playSoundSource(src: string | null): Promise<void> {
  if (!src || typeof window === "undefined") return;
  const request = ++playback;
  const event = SOUND_EVENTS.find(sound => src === `${UPLOAD}${sound.id}`);
  let nextUrl: string | undefined;
  if (event) {
    const blob = await audioStorage<Blob | undefined>("readonly", store => store.get(event.id));
    if (request !== playback) return;
    if (!blob) throw new Error("Звуковой файл недоступен. Выберите его снова.");
    nextUrl = URL.createObjectURL(blob);
  } else if (!BUNDLED_SOUNDS.some(sound => sound.url === src)) {
    throw new Error("Неизвестный источник звука.");
  }
  audio ??= new Audio();
  audio.src = nextUrl ?? src;
  if (objectUrl) URL.revokeObjectURL(objectUrl);
  objectUrl = nextUrl;
  await audio.play();
}
