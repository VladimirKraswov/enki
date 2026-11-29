// Code Mode MCP server: two tools (code_search + code_execute) over the in-house
// image service, so a weak model drives generation with one short script instead
// of orchestrating seven granular tools. Runs under the shared --shared-mcp proxy,
// which injects ENKI_IMAGE_API_KEY; the runtime injects __enkiImageContext.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ListToolsRequestSchema, CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { createImages } from "./image-generation-core.mjs";
import { CODE_MAX_BYTES, execute, MANIFEST, PublicError } from "./codemode-core.mjs";

const configFile = process.argv[2];
const run = createImages({ configFile });

const tools = [
  {
    name: "code_search",
    description: "Прочитать манифест Code Mode: какие функции доступны через объект $ и как их вызывать. Вызывай перед первым скриптом, если не помнишь сигнатуру.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "code_execute",
    description: "Выполнить короткий async-скрипт JavaScript в песочнице Code Mode. Доступен только объект $ (например $.image.draw(prompt, {quality})). Возвращаемое значение приходит текстом, готовые изображения — прямо в чат. Файловая система, process и fetch недоступны.",
    inputSchema: {
      type: "object",
      properties: {
        code: { type: "string", maxLength: CODE_MAX_BYTES, description: "Тело async-функции до 8 КиБ UTF-8. Например: return await $.image.draw('синий квадрат', {quality:'fast'}); По умолчанию quality=fast (~30 с); best — несколько минут, только с явного согласия пользователя." },
      },
      required: ["code"],
      additionalProperties: false,
    },
  },
];

const server = new Server({ name: "codemode", version: "1.0.0" }, { capabilities: { tools: {} } });

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
  const { name, arguments: args = {} } = request.params;
  const context = args.__enkiImageContext;
  if (name === "code_search") {
    return { content: [{ type: "text", text: MANIFEST }] };
  }
  if (name === "code_execute") {
    const vision = [];
    let visionBytes = 0, progress = 0;
    const lastProgress = new Map();
    const { progressToken } = request.params._meta ?? {};
    const result = await execute(args.code, run, context, extra.signal, {
      onProgress(status) {
        if (progressToken === undefined) return;
        const message = JSON.stringify(status);
        if (lastProgress.get(status.id) === message) return;
        lastProgress.set(status.id, message);
        void extra.sendNotification({ method: "notifications/progress", params: {
          progressToken, progress: ++progress, message,
        } }).catch(() => {});
      },
      onVision(images) {
        const size = images.reduce((total, data) => total + data.length, visionBytes);
        if (vision.length + images.length > 8 || size > 16 * 1024 * 1024)
          throw new PublicError("Готовые PNG сохранены. Лимит Vision — 8 изображений и 16 МиБ в кодировке Base64. Запросите ссылки с includeVision=false.");
        visionBytes = size;
        for (const data of images) vision.push({ type: "image", mimeType: "image/png", data });
      },
    });
    if (!result.ok) {
      return { isError: true, content: [{ type: "text", text: result.error }] };
    }
    return { content: [{ type: "text", text: JSON.stringify(result.value) }, ...vision] };
  }
  throw new Error("Неизвестный инструмент Code Mode");
});

process.stdin.on("end", () => void server.close());
await server.connect(new StdioServerTransport());
