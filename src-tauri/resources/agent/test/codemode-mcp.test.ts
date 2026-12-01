import { expect, it } from "vitest";
import { createServer } from "node:http";
import { copyFile, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { officialClient } from "../src/mcp/pool.ts";

it("delivers the image service's intermediate progress over stdio and returns the final status", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "enki-codemode-progress-"));
  const id = "01234567-1234-1234-1234-123456789abc";
  let reads = 0;
  const service = createServer((request, response) => {
    if (request.url !== `/jobs/${id}`) { response.writeHead(404).end(); return; }
    const completed = ++reads === 2;
    response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
      id, state: completed ? "completed" : "running", width: 640, height: 480,
      progress: completed ? { phase: "done", step: 4, steps: 4, percent: 100 } : { phase: "sampling", step: 2, steps: 4, percent: 50 },
    }));
  });
  let client: Awaited<ReturnType<typeof officialClient>> | undefined;
  try {
    await new Promise<void>((resolve, reject) => service.listen(0, "127.0.0.1", resolve).once("error", reject));
    const address = service.address();
    if (!address || typeof address === "string") throw Error("missing loopback test address");
    for (const file of ["codemode.mjs", "codemode-core.mjs", "image-generation-core.mjs",
      "image-generation-context.mjs", "image-generation-http.mjs", "image-generation-png.mjs",
      "image-generation-request.mjs"])
      await copyFile(new URL(`../../shared/${file}`, import.meta.url), path.join(root, file));
    await symlink(fileURLToPath(new URL("../node_modules", import.meta.url)), path.join(root, "node_modules"), "junction");
    const config = path.join(root, "images.json");
    await writeFile(config, JSON.stringify({ enabled: true, endpoint: `http://127.0.0.1:${address.port}` }));
    client = await officialClient(process.execPath, [path.join(root, "codemode.mjs"), config], root);
    const signal = AbortSignal.timeout(10_000);
    await client.connect(signal);
    expect((await client.listTools(signal)).tools).toHaveLength(2);
    const events: unknown[] = [];
    const reply = await client.callTool("code_execute", {
      code: `return await $.image.status({jobId: ${JSON.stringify(id)}}, 5);`,
    }, signal, message => events.push(JSON.parse(message)));
    expect(reply.isError).toBe(false);
    expect(events).toEqual([
      { id, state: "running", width: 640, height: 480, progress: { phase: "sampling", step: 2, steps: 4, percent: 50 } },
      { id, state: "completed", width: 640, height: 480, progress: { phase: "done", step: 4, steps: 4, percent: 100 } },
    ]);
    expect(JSON.parse(String(reply.content[0]?.text))).toEqual(events[1]);
    expect(reads).toBe(2);
  } finally {
    await client?.close();
    await new Promise<void>(resolve => service.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);
