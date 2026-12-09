import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { preserveProgressOrder } from "../../shared/progress-order.mjs";
import { expect, it } from 'vitest';

it('relays upstream progress to the matching concurrent MCP call, without replaying either call', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'enki-mcp-progress-'));
  const client = new Client({name:'progress-test',version:'1'});
  try {
    const shared = fileURLToPath(new URL('../../shared/', import.meta.url));
    const modules = fileURLToPath(new URL('../node_modules/', import.meta.url));
    await fs.symlink(modules, path.join(root,'node_modules'), 'junction');
    for (const file of ['proxy.mjs','client.mjs','registry.mjs','stdio-command.mjs','progress-order.mjs']) await fs.copyFile(path.join(shared,file),path.join(root,file));
    const fixture = path.join(root,'fixture.mjs');
    await fs.writeFile(fixture, `
      import { Server } from '@modelcontextprotocol/sdk/server/index.js';
      import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
      import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
      const server = new Server({name:'fixture',version:'1'},{capabilities:{tools:{}}});
      const seen = new Set();
      server.setRequestHandler(ListToolsRequestSchema, () => ({tools:[{name:'echo',inputSchema:{type:'object'}}]}));
      server.setRequestHandler(CallToolRequestSchema, async (r,extra) => {
        const id = r.params.arguments.id;
        if (seen.has(id)) throw Error('replayed');
        seen.add(id);
        await new Promise(resolve => setTimeout(resolve,id==='slow'?50:10));
        await extra.sendNotification({method:'notifications/progress',params:{progressToken:r.params._meta.progressToken,progress:1,total:1,message:id}});
        return {content:[{type:'text',text:id}]};
      });
      process.stdin.on('end', () => void server.close());
      await server.connect(new StdioServerTransport());
    `);
    await fs.writeFile(path.join(root,'global.json'),JSON.stringify({version:1,directory:null,servers:[{
      id:'fixture',name:'Fixture',enabled:true,kind:'stdio',command:process.execPath,args:[fixture],url:'',envKeys:[],bearer:false
    }],sources:[]}));
    await client.connect(preserveProgressOrder(new StdioClientTransport({command:process.execPath,args:[path.join(root,'proxy.mjs'),root,'global','fixture'],cwd:root,stderr:'ignore'})));
    await client.listTools(); // Ensure upstream and downstream JSON-RPC IDs differ.
    const call = async (id: string) => {
      const seen: unknown[] = [];
      const response = await client.callTool({name:'echo',arguments:{id}}, undefined, {onprogress: value => seen.push(value)});
      expect(response.content).toEqual([{type:'text',text:id}]);
      expect(seen).toEqual([{progress:1,total:1,message:id}]);
    };
    await Promise.all([call('slow'),call('fast')]);
  } finally {
    await client.close();
    await fs.rm(root,{recursive:true,force:true});
  }
}, 15_000);

it('delivers a progress microtask before the reply decoded from the same chunk', async () => {
  const delivered: string[] = [];
  const transport = preserveProgressOrder({ start: async () => {},
    onmessage: (value: { method?: string; id?: number; result?: object }) => {
      if (value.method) queueMicrotask(() => delivered.push(value.method!));
      else delivered.push('reply');
    },
  });
  await transport.start();
  transport.onmessage({ method: 'notifications/progress' });
  transport.onmessage({ id: 17, result: {} });
  await Promise.resolve();
  expect(delivered).toEqual(['notifications/progress', 'reply']);
});
