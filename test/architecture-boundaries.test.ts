import { afterEach, expect, it } from 'vitest';
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const roots: string[] = [];
afterEach(() => { while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true }); });
it('checks the Runtime graph, rejects implementation leaks and accepts pure shared contracts and type edges', () => {
  const root = mkdtempSync(path.join(os.tmpdir(),'enki-architecture-')); roots.push(root);
  const put = (name:string, contents:string) => { const f=path.join(root,name); mkdirSync(path.dirname(f),{recursive:true}); writeFileSync(f,contents); };
  const agent='src-tauri/resources/agent/src/';
  put('scripts/check-architecture.mjs',''); cpSync('scripts/check-architecture.mjs',path.join(root,'scripts/check-architecture.mjs'));
  symlinkSync(path.resolve('node_modules'),path.join(root,'node_modules'),process.platform==='win32'?'junction':'dir');
  const check=()=>spawnSync(process.execPath,['scripts/check-architecture.mjs'],{cwd:root,encoding:'utf8',timeout:10000});
  put('src/client.ts',`export {schema} from '../${agent}protocol';`); put(agent+'protocol.ts','export const schema = 1;');
  put(agent+'core.ts',"import type {Api} from './server.ts';"); put(agent+'server.ts',"import './core.ts';");
  expect(check().status).toBe(0);
  put(agent+'core.ts',"import './server.ts';"); put('src/client.ts',`import '../${agent}server';`);
  put(agent+'protocol.ts',"import 'node:fs'; import './core';");
  const bad=check(); expect(bad.status).toBe(1);
  for (const message of ['Runtime import cycle','UI and Runtime','Shared contract imports implementation','Shared contract imports runtime package']) expect(bad.stderr).toContain(message);
});
