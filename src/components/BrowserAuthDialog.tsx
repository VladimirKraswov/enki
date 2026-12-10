import { useEffect, useId, useRef, useState } from "react";

export const exactBrowserInput = { autoCapitalize: "none", autoCorrect: "off", spellCheck: false } as const;

export function BrowserAuthDialog({ origin, pending, blocked, error, onSubmit, onCancel }: {
  origin: string; pending: boolean; blocked: boolean; error: string;
  onSubmit: (username: string, password: string) => void; onCancel: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null), password = useRef<HTMLInputElement>(null);
  const [visible, setVisible] = useState(false);
  const title = useId(), details = useId(), feedback = useId();
  useEffect(() => {
    const node = dialog.current, previous = document.activeElement;
    node?.showModal?.();
    return () => {
      node?.close?.();
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({preventScroll:true});
    };
  }, []);
  useEffect(() => {
    if (error && !pending) password.current?.focus({preventScroll:true});
  }, [error, pending]);
  return <dialog className="browser-auth-dialog" ref={dialog} aria-labelledby={title} aria-describedby={details}
    onCancel={event => { event.preventDefault(); if (!pending) onCancel(); }}>
    <h2 id={title}>Вход на сайт</h2>
    <p id={details}>Сайт запрашивает логин и пароль.</p>
    <div className="browser-auth-origin" dir="ltr">{origin}</div>
    <form aria-label="Вход на сайт" aria-busy={pending} onSubmit={event => {
      event.preventDefault();
      if (pending || blocked) return;
      const data = new FormData(event.currentTarget);
      if (password.current) password.current.value = "";
      setVisible(false);
      onSubmit(String(data.get("username") ?? ""), String(data.get("password") ?? ""));
    }}>
      <label className="browser-auth-field">Логин
        <input autoFocus name="username" {...exactBrowserInput} autoComplete="username" maxLength={256} required readOnly={pending}/>
      </label>
      <div className="browser-auth-field">
        <label htmlFor={`${title}-password`}>Пароль</label>
        <div className="browser-auth-password">
          <input id={`${title}-password`} ref={password} name="password" type={visible ? "text" : "password"} {...exactBrowserInput}
            autoComplete="current-password" maxLength={1024} required readOnly={pending} aria-describedby={error ? feedback : undefined}/>
          <button type="button" className="btn" aria-pressed={visible} disabled={pending} onClick={() => setVisible(!visible)}>{visible ? "Скрыть" : "Показать"}</button>
        </div>
      </div>
      {error && <p id={feedback} className="browser-auth-error" role="alert">{error}</p>}
      {pending && <p role="status">Проверяю данные…</p>}
      {!pending && blocked && <p role="status">Дождитесь завершения действия браузера.</p>}
      <div className="browser-auth-actions">
        <button type="button" className="btn" disabled={pending} onClick={onCancel}>Отмена</button>
        <button type="submit" className="btn primary" disabled={pending || blocked}>Войти</button>
      </div>
    </form>
  </dialog>;
}
