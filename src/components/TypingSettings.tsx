import { useAppSelector, store } from "../state/store";
import type { TypingPrefs } from "../state/prefs";

const ROWS: { key: keyof TypingPrefs; title: string; description: string }[] = [
  { key: "autocorrect", title: "Автоправки и подсказки", description: "Система предлагает замену слова и вставляет её по пробелу: «root» превращается в «Root», а команда ломается. По умолчанию выключено." },
  { key: "autocapitalize", title: "Заглавная буква в начале строки", description: "Первую букву предложения делает заглавной. Для команд, путей и идентификаторов это лишнее." },
  { key: "spellcheck", title: "Проверка орфографии", description: "Подчёркивает слова, которых нет в словаре системы; технические термины при этом выглядят ошибками." },
];

/** Typing aids are a personal habit, not a policy: every switch is off by default
 * so a typed English word or command is never rewritten behind the owner's back. */
export default function TypingSettings() {
  const typing = useAppSelector(state => state.prefs.typing);
  return <section className="setting-group typing-settings" aria-label="Ввод текста">
    <h2>Ввод текста</h2>
    <p>Что система может делать во время набора. Всё выключено: напечатанное слово остаётся ровно таким, каким его набрали.</p>
    <div className="setting-card">
      {ROWS.map(row => <div className="setting-row" key={row.key}>
        <div className="setting-label"><div className="setting-field-heading"><span>{row.title}</span></div><p>{row.description}</p></div>
        <div className="setting-control">
          <input type="checkbox" aria-label={row.title} checked={typing?.[row.key] === true}
            onChange={event => store.setTyping({ [row.key]: event.target.checked } as Partial<TypingPrefs>)} />
        </div>
      </div>)}
    </div>
    <p>Изменения применяются сразу: поле сообщения и поле правки сообщения перестают предлагать замены. Клавиатура и раскладка не меняются, это только подсказки системы.</p>
  </section>;
}
