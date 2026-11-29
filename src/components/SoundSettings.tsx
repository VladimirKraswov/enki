// Assign notification sounds per event: a bundled set or the owner's own file.
import { useRef, useState } from "react";
import { store, useAppState } from "../state/store";
import { BUNDLED_SOUNDS, SOUND_EVENTS, SOUND_FILE_ACCEPT, resolveEventSound, playSoundSource, saveEventSoundFile, type SoundEvent } from "../native/sound";
import { Icon } from "./Icon";

export function SoundSettings() {
  const s = useAppState();
  const [busy, setBusy] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const target = useRef<SoundEvent | null>(null);

  const preview = (event: SoundEvent) => {
    void playSoundSource(resolveEventSound(store.state.prefs.sounds, event)).catch(error =>
      store.setUi({ toast: `Не удалось прослушать звук: ${error instanceof Error ? error.message : String(error)}` }));
  };
  const upload = async (event: SoundEvent, file: File) => {
    setBusy(true);
    try {
      store.setEventSound(event, await saveEventSoundFile(event, file));
      preview(event);
    } catch (error) {
      store.setUi({ toast: `Не удалось сохранить звук: ${error instanceof Error ? error.message : String(error)}` });
    } finally { setBusy(false); }
  };

  return <section className="sound-settings" aria-label="Звуки уведомлений">
    <p className="settings-note">Можно загрузить WAV, MP3, OGG, M4A, AAC или FLAC размером до 2 МБ.</p>
    <input ref={picker} type="file" accept={SOUND_FILE_ACCEPT} hidden onChange={e => {
      const file = e.currentTarget.files?.[0], event = target.current;
      e.currentTarget.value = "";
      target.current = null;
      if (file && event) void upload(event, file);
    }} />
    {SOUND_EVENTS.map(({ id, label }) => {
      const value = s.prefs.sounds?.[id] ?? id;
      const uploaded = value.startsWith("upload:"), legacy = value.startsWith("custom:");
      const isCustom = uploaded || legacy;
      return <div className="sound-row" key={id}>
        <div className="setting-label"><b>{label}</b><small>{uploaded ? value.slice("upload:".length) : legacy ? "Выберите файл снова" : BUNDLED_SOUNDS.find(b => b.id === value)?.label}</small></div>
        <div className="sound-controls">
          <select aria-label={`Звук: ${label}`} value={isCustom ? "custom" : value} onChange={e => { if (e.target.value !== "custom") store.setEventSound(id, e.target.value); }} disabled={!!busy}>
            {BUNDLED_SOUNDS.map(b => <option key={b.id} value={b.id}>{b.label}</option>)}
            {isCustom && <option value="custom">Свой файл…</option>}
            <option value="">Без звука</option>
          </select>
          <button className="icon-btn" aria-label={`Загрузить звук для «${label}»`} title="Загрузить свой звук" disabled={busy} onClick={() => { target.current = id; picker.current?.click(); }}><Icon name="file" size={15} /></button>
          <button className="icon-btn" aria-label={`Прослушать «${label}»`} title="Прослушать" disabled={busy || legacy || !value} onClick={() => preview(id)}><Icon name="arrow" size={15} /></button>
        </div>
      </div>;
    })}
  </section>;
}
