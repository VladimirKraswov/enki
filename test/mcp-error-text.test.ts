// Proxy HTML must never reach the chat: one readable sentence plus the real cause.
import { expect, it } from "vitest";
import { mcpErrorText } from "../src-tauri/resources/shared/pi-extension";

const result = (text: string) => ({ content: [{ type: "text", text }] }) as never;

it("strips proxy markup from a 413 and names the cause", () => {
  const text = mcpErrorText(result("<html><head><title>413 Request Entity Too Large</title></head><body><center>openresty</center></body></html>"));
  expect(text).not.toContain("<html>");
  expect(text).toContain("413");
  expect(text).toContain("client_max_body_size");
  expect(text).toContain("Не повторяйте действие вслепую");
});

it("keeps a plain MCP error intact", () => {
  const text = mcpErrorText(result("compute-mesh: сервис недоступен"));
  expect(text).toBe("MCP сообщил об ошибке: compute-mesh: сервис недоступен Не повторяйте действие вслепую.");
});
