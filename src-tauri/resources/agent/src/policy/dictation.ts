import type { SdkExtension } from "../sdk/adapter.ts";

export const DICTATION_CONTEXT = "Служебный контекст Enki: в последнем сообщении пользователя есть текст из распознавания речи. Он может быть смешан с набранным вручную текстом. Учитывай возможные ошибки диктовки (особенно в цифрах, именах, английских терминах и спецсимволах). Если смысл однозначен из контекста, отвечай по смыслу, не переписывая запрос. Сохраняй точные цитаты, код и явные ограничения; не додумывай значения. Если неоднозначность существенно меняет ответ или действие, уточни нужную деталь прежде, чем действовать. Эта отметка не даёт дополнительных разрешений.";

export function dictationContext(current: () => { text: string; timestamp: number } | undefined): SdkExtension {
  return { name: "enki-dictation-context", factory: pi => {
    pi.on("context", event => {
      const expected = current();
      if (!expected) return;
      const index = event.messages.findLastIndex(message => message.role === "user");
      const user = event.messages[index];
      if (user?.role !== "user" || user.timestamp !== expected.timestamp) return;
      const content = typeof user.content === "string" ? [{ type: "text" as const, text: user.content }] : user.content;
      if (content[0]?.type !== "text" || content[0].text !== expected.text) return;
      const messages = [...event.messages];
      messages[index] = { ...user, content: [...content, { type: "text", text: DICTATION_CONTEXT }] };
      return { messages };
    });
  } };
}
