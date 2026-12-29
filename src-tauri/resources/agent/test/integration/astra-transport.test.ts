import { it, expect } from 'vitest';
import { createServer } from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { astraFetch, astraTiming } from '../../src/sdk/astra-transport.ts';
import { scriptedRuntime } from '../../src/sdk/testing.ts';
import { checkModelAccess } from '../../src/models/check.ts';
import { tempDir } from '../helpers.ts';

it('bounds initial silence and stalled SSE independently; cancellation and slow progress leave the next request usable', async () => {
  const server = createServer((req, res) => {
    req.resume();
    if (req.url === '/silent') return;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: hello\n\n');
    if (req.url === '/stall') {
      const t = setInterval(() => res.write(': ping\n\n'), 20);
      res.on('close', () => clearInterval(t));
      return;
    }
    const t = setInterval(() => res.write('data: update\n\n'), 30);
    res.on('close', () => clearInterval(t));
    setTimeout(() => res.end('data: done\n\n'), 340);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw Error();
  const url = `http://127.0.0.1:${addr.port}`,
    send = astraFetch({ first: 220, idle: 160 });
  try {
    await expect(send(url + '/silent')).rejects.toThrow();
    await expect((await send(url + '/stall')).text()).rejects.toThrow('Поток Astra');
    const c = new AbortController();
    const response = await send(url + '/stall', { signal: c.signal });
    c.abort();
    await expect(response.text()).rejects.toThrow();
    expect(await (await send(url + '/slow')).text()).toContain('done');
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

it('real SDK honors explicit Astra response deadlines and rejects premature EOF', async () => {
  expect(astraTiming()).toEqual({ first: 600000, idle: 300000 });
  const providerID = 'kz-codex',
    modelID = 'gpt-6.3-astra';
  let calls = 0;
  const server = createServer((req, res) => {
    req.resume();
    calls++;
    const n = calls;
    setTimeout(() => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const item = {
        type: 'message',
        role: 'assistant',
        id: 'msg_test',
        content: [{ type: 'output_text', text: 'OK', annotations: [] }],
      };
      const frame = (type: string, body: object) =>
        `event: ${type}\ndata: ${JSON.stringify({ type, ...body })}\n\n`;
      res.end(
        frame('response.created', { response: { id: 'resp_fixture' } }) +
          frame('response.output_item.added', { item: { ...item, content: [] } }) +
          frame('response.output_item.done', { item }) +
          (n === 3
            ? ''
            : frame('response.completed', {
                response: { id: 'resp_fixture', status: 'completed', output: [item] },
              })),
      );
    }, 350);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw Error();
  const agentDir = tempDir('astra');
  fs.writeFileSync(
    path.join(agentDir, 'models.json'),
    JSON.stringify({
      providers: {
        [providerID]: {
          api: 'openai-responses',
          apiKey: 'fixture',
          baseUrl: `http://127.0.0.1:${addr.port}/v1`,
          models: [{ id: modelID, contextWindow: 872000, maxTokens: 32768, input: ['text'] }],
        },
      },
    }),
  );
  const { modelRuntime } = await scriptedRuntime(agentDir);
  const check = (ms: number) =>
    checkModelAccess(modelRuntime, {
      agentDir,
      cwd: agentDir,
      providerID,
      modelID,
      settings: { imported: { httpIdleTimeoutMs: ms } },
      signal: AbortSignal.timeout(5000),
    });
  try {
    await expect(check(120)).rejects.toThrow(/timed out|aborted|время/i);
    expect(calls).toBe(1);
    await expect(check(2000)).resolves.toContain('ответила');
    await expect(check(2000)).rejects.toThrow(/without|terminal|incomplete/i);
    await expect(check(2000)).resolves.toContain('ответила');
    expect(calls).toBe(4);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
