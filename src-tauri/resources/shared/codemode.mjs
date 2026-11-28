// Code Mode MCP server: two tools (code_search + code_execute) over the in-house
// image service, so a weak model drives generation with one short script instead
// of orchestrating seven granular tools. Runs under the shared --shared-mcp proxy,
// which injects ENKI_IMAGE_API_KEY; the runtime injects __enkiImageContext.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ListToolsRequestSchema, CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";
import { createImages } from "./image-generation-core.mjs";
import { execute, MANIFEST } from "./codemode-core.mjs";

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
        code: { type: "string", maxLength: 9000, description: "Тело async-функции. Например: return await $.image.draw('синий квадрат', {quality:'fast'}); По умолчанию quality=fast (~30 с); best — несколько минут, только с явного согласия пользователя." },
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
    const result = await execute(args.code, run, context, extra.signal);
    if (!result.ok) {
      return { isError: true, content: [{ type: "text", text: result.error }] };
    }
    const blocks = [{ type: "text", text: JSON.stringify(result.value) }];
    const images = result.value?.images;
    if (Array.isArray(images)) {
      for (const image of images) {
        if (typeof image?.url !== "string" || !image.url.startsWith("file://")) continue;
        try {
          const data = await readFile(fileURLToPath(image.url));
          blocks.push({ type: "image", mimeType: "image/png", data: data.toString("base64") });
        } catch { /* A missing file is reported in text; never invent the image. */ }
      }
    }
    return { content: blocks };
  }
  throw new Error("Неизвестный инструмент Code Mode");
});

process.stdin.on("end", () => void server.close());
await server.connect(new StdioServerTransport());
