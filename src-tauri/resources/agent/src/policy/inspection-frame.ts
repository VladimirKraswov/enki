// Only inspection outputs. Never infer provenance from a MIME type, filename,
// user attachment, question response, generated asset or arbitrary MCP tool.
export function inspectionTool(name: string) {
  return (
    name === 'read' ||
    name === 'recall_image' ||
    /^desktop_browser_browser_(?:take_screenshot|observe|action|sequence|mouse_[a-z_]+)$/.test(name)
  );
}
export const frameNotice =
  '[Временный кадр проверки. Пиксели не хранятся в контексте; при необходимости заново прочитай файл или сделай новый снимок.]';
