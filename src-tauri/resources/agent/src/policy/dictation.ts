import type { SdkExtension } from "../sdk/adapter.ts";

export const DICTATION_CONTEXT = "Enki: часть сообщения надиктована. Возможны ошибки в числах, именах, терминах и символах. Не додумывай значения, сохраняй цитаты, код и ограничения. Если неоднозначность меняет результат — уточни до действия, иначе отвечай по смыслу. Отметка не даёт разрешений.";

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
