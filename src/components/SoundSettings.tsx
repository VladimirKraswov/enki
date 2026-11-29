// Assign notification sounds per event: a bundled set or the owner's own file.
import { useState } from "react";
import { store, useAppState } from "../state/store";
import { BUNDLED_SOUNDS, SOUND_EVENTS, resolveEventSound, playSoundSource, type SoundEvent } from "../native/sound";
import { Icon } from "./Icon";

function assignmentFor(sounds: Partial<Record<string, string>> | undefined, event: SoundEvent): string {
  const value = sounds?.[event];
  return value ?? event; // default: the bundled sound with the same id
}

export function SoundSettings() {
  const s = useAppState();
  const [busy, setBusy] = useState<string | null>(null);
  const custom = Object.entries(s.prefs.sounds ?? {})
    .filter(([, value]) => typeof value === "string" && value.startsWith("custom:"))
    .map(([event, value]) => ({ event, path: (value as string).slice("custom:".length) }));

  const choose = async (event: SoundEvent) => {
    if (busy) return;
    setBusy(event);
    try {
      const { open } = await import("@tauri-apps/plugin-dialog");
      const picked = await open({ multiple: false, title: "Выберите звук", filters: [{ name: "Звук", extensions: ["wav", "mp3", "ogg", "m4a", "aac", "flac"] }] });
      if (typeof picked === "string" && picked) {
        store.setEventSound(event, `custom:${picked}`);
        void playSoundSource(resolveEventSound(store.state.prefs.sounds, event));
      }
    } catch (error) {
      store.setUi({ toast: `Не удалось выбрать звук: ${error instanceof Error ? error.message : String(error)}` });
    } finally { setBusy(null); }
  };

  const preview = (event: SoundEvent) => { void playSoundSource(resolveEventSound(store.state.prefs.sounds, event)); };

  return <section className="sound-settings" aria-label="Звуки уведомлений">
    <p className="settings-note">Назначьте звук каждому событию или загрузите свой файл (wav/mp3/ogg).</p>
    {SOUND_EVENTS.map(({ id, label }) => {
      const value = assignmentFor(s.prefs.sounds, id);
      const isCustom = value.startsWith("custom:");
      return <div className="sound-row" key={id}>
        <div className="setting-label"><b>{label}</b><small>{isCustom ? value.slice("custom:".length) : BUNDLED_SOUNDS.find(b => b.id === value)?.label}</small></div>
        <div className="sound-controls">
          <select aria-label={`Звук: ${label}`} value={isCustom ? "custom" : value} onChange={e => { if (e.target.value !== "custom") store.setEventSound(id, e.target.value || ""); }} disabled={!!busy}>
            {BUNDLED_SOUNDS.map(b => <option key={b.id} value={b.id}>{b.label}</option>)}
            {isCustom && <option value="custom">Свой файл…</option>}
            <option value="">Без звука</option>
          </select>
          <button className="icon-btn" aria-label={`Загрузить звук для «${label}»`} title="Загрузить свой звук" disabled={!!busy} onClick={() => void choose(id)}><Icon name="file" size={15} /></button>
          <button className="icon-btn" aria-label={`Прослушать «${label}»`} title="Прослушать" onClick={() => preview(id)}><Icon name="arrow" size={15} /></button>
        </div>
      </div>;
    })}
    {custom.length > 0 && <p className="settings-note">Свои файлы: {custom.map(c => c.path.split("/").slice(-1)[0]).join(", ")}</p>}
  </section>;
}
