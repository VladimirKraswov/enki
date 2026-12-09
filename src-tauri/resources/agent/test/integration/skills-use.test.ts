import fs from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { fauxAssistantMessage, fauxToolCall } from '../../src/sdk/testing.ts';
import { harness, newSession, promptCommand, stream, type Harness } from '../helpers.ts';

let h: Harness | undefined;
afterEach(async () => { await h?.stop(); h = undefined; });

it('offers descriptions but no bodies, then publishes a load receipt in SSE and durable history only after success', async () => {
  const target = h = await harness();
  const dir = h.project('skills-project');
  const root = h.project('connected-skill-source');
  for (const [name, extra] of [['channel-posts', ''], ['manual-only', 'disable-model-invocation: true\n']]) {
    const folder = path.join(root, name);
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'SKILL.md'), `---\nname: ${name}\ntitle: Посты в канал\ndescription: Составь пост из заметки\n${extra}---\n\nFIXTURE-${name}-BODY`);
  }
  expect((await h.request('PUT', '/settings', { skillPaths: [root] })).status).toBe(200);
  const sid = await newSession(h, dir, { permission: [{ permission: '*', pattern: '*', action: 'deny' }, { permission: 'read', pattern: '*', action: 'allow' }] });
  const sse = stream(h, `directory=${encodeURIComponent(dir)}`);
  await sse.hello;
  const call = (id: string, name: string) => fauxToolCall('use_skill', { name }, { id });
  try {
    h.scripted.setResponses([
      async context => {
        expect(context.systemPrompt).toContain('Составь пост из заметки');
        expect(context.systemPrompt).toContain('используй use_skill вместо read или bash');
        expect(context.systemPrompt).not.toContain('FIXTURE-channel-posts-BODY');
        expect(context.systemPrompt).not.toContain('manual-only');
        expect(context.tools?.map(tool => tool.name)).toContain('use_skill');
        return fauxAssistantMessage([call('ok', 'channel-posts'), call('hidden', 'manual-only'), call('path', '../../outside')], { stopReason: 'toolUse' });
      },
      async context => {
        const text = JSON.stringify(context.messages);
        expect(text).toContain('FIXTURE-channel-posts-BODY');
        expect(text).not.toContain('FIXTURE-manual-only-BODY');
        return fauxAssistantMessage('Черновик готов.');
      },
    ]);
    await h.command(promptCommand(h, 'load-skill', sid, dir, 'Из голосовой заметки сделай публикацию для канала.'));
    expect((await h.waitReceipt('load-skill', ['completed', 'failed'])).state).toBe('completed');
    const meta = { enkiSkill: { name: 'channel-posts', title: 'Посты в канал' } };
    await sse.waitFor(e => e.event.type === 'message.part.updated' && JSON.stringify(e.event).includes('enkiSkill'));
    const history = await target.request<{ messages: Array<{ parts: Array<{ callID?: string; state?: unknown }> }> }>('GET', `/sessions/${sid}/messages`);
    const parts = history.body.messages.flatMap(m => m.parts);
    expect(parts.find(p => p.callID === 'ok')?.state).toMatchObject({ status: 'completed', metadata: meta });
    for (const id of ['hidden', 'path']) expect(parts.find(p => p.callID === id)?.state).toMatchObject({ status: 'error' });
    expect(sse.events.filter(e => e.event.type === 'permission.asked')).toEqual([]);
  } finally { sse.close(); }
});
