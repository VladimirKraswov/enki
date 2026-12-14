import fs from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { harness, tempDir } from './helpers.ts';

it('isolates new workspaces, reopens historical IDs and rejects ambiguous or linked roots', async () => {
  const base = tempDir('chat-layout'), data = path.join(base, 'runtime');
  const old = 'historical-001', id = 'new-workspace-01';
  const legacy = path.join(base, 'chats', old), root = path.join(base, 'workspaces', 'chats');
  fs.mkdirSync(legacy, { recursive: true });
  fs.writeFileSync(path.join(legacy, 'keep'), 'original');
  const h = await harness({ data });
  try {
    const prepare = (id: string) => h.request('POST', '/workspaces/chat', {id});
    expect((await prepare(old)).body).toEqual({directory:legacy,root:path.dirname(legacy)});
    expect((await h.request('GET','/paths')).body).toMatchObject({chats:root});
    const next = path.join(root,id);
    expect((await prepare(id)).body).toEqual({directory:next,root});
    fs.writeFileSync(path.join(next,'work'), 'saved');
    expect((await prepare(id)).body).toEqual({directory:next,root});
    expect(fs.readFileSync(path.join(next,'work'),'utf8')).toBe('saved');
    expect(fs.existsSync(path.join(root,old))).toBe(false);
    expect(fs.existsSync(path.join(base,'chats',id))).toBe(false);
    expect(fs.readFileSync(path.join(legacy,'keep'),'utf8')).toBe('original');
    expect(h.runtime.paths.sessions).toBe(path.join(data,'sessions'));
    const url = 'data:image/png;base64,AQID';
    const a = h.runtime.attachments.put(url,'one.png','queue:one');
    const b = h.runtime.attachments.put(url,'two.png','queue:two');
    expect(fs.readdirSync(path.join(data,'attachments'))).toEqual([a.sha256]);
    h.runtime.attachments.release('queue:one');
    expect(h.runtime.attachments.dataUrl(b.id)).toBe(url);
    expect(fs.readdirSync(next)).toEqual(['work']);
    fs.mkdirSync(path.join(root,old));
    expect(() => h.runtime.prepareChatWorkspace(old)).toThrow();
    expect(() => h.runtime.prepareChatWorkspace('../outside-000')).toThrow();
    const outside = tempDir('outside');
    fs.renameSync(path.join(base,'workspaces'), path.join(base,'saved'));
    fs.symlinkSync(outside,path.join(base,'workspaces'),'junction');
    expect(() => h.runtime.prepareChatWorkspace(id)).toThrow();
    expect(fs.readdirSync(outside)).toEqual([]);
  } finally { await h.stop(); }
});
