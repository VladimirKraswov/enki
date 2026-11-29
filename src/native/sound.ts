// Notification sounds: a bundled set plus the owner's own files. Playback goes
// through a single hidden <audio>, so any assignment (bundled name or a custom
// path served by convertFileSrc) plays in every supported platform.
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

/** Map a sound assignment ("bundled-id" or "custom:<path>") to a playable source. */
export function resolveEventSound(sounds: Partial<Record<string, string>> | undefined, event: SoundEvent): string | null {
  const assignment = sounds?.[event];
  if (!assignment) return BUNDLED_SOUNDS.find(s => s.id === event)?.url ?? null;
  if (assignment.startsWith("custom:")) return assignment.slice("custom:".length);
  const bundled = BUNDLED_SOUNDS.find(s => s.id === assignment);
  return bundled ? bundled.url : null;
}

export async function playSoundSource(src: string | null): Promise<void> {
  try {
    if (!src) return;
    if (typeof window === "undefined") return;
    if (!audio) audio = new Audio();
    // A custom file lives outside the webview root: ask Tauri to serve it.
    if (src.startsWith("/sounds/")) audio.src = src;
    else {
      const { convertFileSrc } = await import("@tauri-apps/api/core");
      audio.src = convertFileSrc(src);
    }
    await audio.play().catch(() => { /* Autoplay may be blocked until the first click. */ });
  } catch { /* Sounds are decorative; never break a turn because of one. */ }
}

/** Play a source that is already resolved (bundled URL or custom path). */
export async function playEventSoundFrom(src: string | null): Promise<void> {
  return playSoundSource(src);
}
