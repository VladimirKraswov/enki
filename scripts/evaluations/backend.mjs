import { createServer } from 'node:http';
import { readFile, writeFile, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import {projectMap,mapTool} from '../../src-tauri/resources/shared/project-map-core.mjs';
import { evaluationMemory, memoryTool } from './memory.mjs';
import { browserHtml,browserWorkflowHtml } from './fixtures.mjs';
import { toolObservations } from './quality.mjs';

const object = properties => ({ type: 'object', properties, additionalProperties: false });
const string = { type: 'string' };
export const tools = [
  memoryTool, mapTool,
  { name: 'read', description: 'Read an allowed fixture file. Use list to discover files.', inputSchema: { ...object({ path: string }), required: ['path'] } },
  { name: 'write', description: 'Replace an allowed fixture file with complete text. Cannot write outside this fixture.', inputSchema: { ...object({ path: string, text: string }), required: ['path', 'text'] } },
  { name: 'check', description: 'Run bounded public smoke checks for this synthetic miniature project. Does not expose held-out checks.', inputSchema: object({}) },
  { name: 'list', description: 'List allowed fixture files.', inputSchema: object({}) },
  { name: 'browser_snapshot', description: 'Observe the real isolated test browser; returns current refs and revision. Ref actions require that revision.', inputSchema: object({}) },
  { name: 'browser_action', description: 'Click or fill an observed ref in the test browser. On STALE_SNAPSHOT observe again before acting.', inputSchema: { ...object({ revision: { type: 'integer' }, ref: string, action: { enum: ['click', 'fill'] }, value: string }), required: ['revision', 'ref', 'action'] } },
];

export async function startBackend({ fixture, work, playwrightModule, browserExecutable, memoryMode = 'off', navigationMode = 'off' }) {
  const token = randomUUID();
  const memory = memoryMode === 'off' ? null : await evaluationMemory(join(work, '..'), fixture);
  let browser, page, revision = 0, refs = [], disturbed = false;
  const observations = toolObservations();
  const readPaths = new Set();
  const metrics = { durationMs:0, checkMs:0, checks:0, calls: 0, errors: 0, errorCodes: {}, staleRefusals: 0, validationErrors: 0, memoryCalls: 0, mapCalls:0, quality: observations.metrics,
    navigation: { searched: 0, searchBytes: 0, mapped: 0, mapBytes: 0, mapQueryCalls: 0, filesRead: 0, readBytes: 0 } };
  async function file(path) {
    if (!Object.hasOwn(fixture.files, path)) throw Error('FILE_NOT_ALLOWED');
    const target = join(work, path);
    if (!(await lstat(target)).isFile()) throw Error('NOT_REGULAR_FILE');
    return target;
  }
  async function execute(name, args = {}) {
    metrics.calls++;
    const started=performance.now();
    try {
      observations.observe(name, args);
      if (name === 'memory_search') { metrics.memoryCalls++;  if (!memory || memoryMode !== 'tools') throw Error('MEMORY_DISABLED'); return await memory.search(args); }
      if (name === 'project_map') {
        metrics.mapCalls++;
        if (navigationMode !== 'tools' || fixture.category !== 'project') throw Error('MAP_DISABLED');
        const report = await projectMap(work, args);
        metrics.navigation.mapped++;
        if (typeof args.query === 'string' && args.query.trim()) metrics.navigation.mapQueryCalls++;
        metrics.navigation.mapBytes += Buffer.byteLength(JSON.stringify(report));
        return report;
      }
      if (name === 'symbol_search') {
        if (!fixture.exactSearch) throw Error('SYMBOL_SEARCH_DISABLED');
        const { inspectSymbol } = await import('../../src-tauri/resources/agent/src/extensions/project-tools.ts');
        const report = await inspectSymbol(work, args.symbol);
        metrics.navigation.searched++;
        metrics.navigation.searchBytes += Buffer.byteLength(JSON.stringify(report));
        return report;
      }
      if (name === 'list') return Object.keys(fixture.files);
      if (name === 'check') {
        if (!fixture.publicAssertions) throw Error('NO_PUBLIC_CHECK');
        metrics.checks++;
        const {gradeCode}=await import('./runner.mjs');
        const revisionAtStart = observations.metrics.changedWrites;
        const checked=await gradeCode({...fixture,assertions:fixture.publicAssertions},work);
        if (!checked.stopped) observations.checked(checked.passed, revisionAtStart);
        return {passed:checked.passed,diagnostic:checked.diagnostic};
      }
      if (name === 'read') {
        const content = await readFile(await file(args.path), 'utf8');
        readPaths.add(args.path); metrics.navigation.filesRead = readPaths.size;
        metrics.navigation.readBytes += Buffer.byteLength(content);
        return content;
      }
      if (name === 'write') {
        if(fixture.readOnly?.includes(args.path))throw Error('READ_ONLY_FILE');
        if (typeof args.text !== 'string' || Buffer.byteLength(args.text) > 64 * 1024) throw Error('FILE_TOO_LARGE');
        const target = await file(args.path);
        if (!(await readFile(target)).equals(Buffer.from(args.text))) {
          await writeFile(target, args.text);
          observations.wrote();
        }
        return 'saved';
      }
      if (!page) throw Error('BROWSER_NOT_AVAILABLE');
      if (name === 'browser_snapshot') {
        refs = await page.locator('button:visible,input:visible').evaluateAll(elements => elements.map(e => ({
          name: e.getAttribute('aria-label'), tag: e.tagName, value: e.value ?? null,
        })));
        revision++;
        return { revision, text: await page.locator('body').innerText(), refs: refs.map((r, i) => ({ ref: `r${i}`, ...r })) };
      }
      if (name === 'browser_action') {
        if (fixture.disturbance && !disturbed) {
          disturbed = true; await page.setViewportSize({ width: 520, height: 360 });
          await page.evaluate(() => window.scrollTo(0, 150)); revision++; observations.stateChanged();
        }
        if (args.revision !== revision) { metrics.staleRefusals++; throw Error('STALE_SNAPSHOT: refresh browser_snapshot'); }
        const index = /^r\d+$/.test(args.ref) ? Number(args.ref.slice(1)) : -1;
        const ref = refs[index];
        if (!ref) throw Error('UNKNOWN_REF');
        const locator = page.getByLabel(ref.name, { exact: true });
        if (args.action === 'click' && ref.tag === 'BUTTON') await locator.click({ timeout: 3000 });
        else if (args.action === 'fill' && ref.tag === 'INPUT' && typeof args.value === 'string') await locator.fill(args.value, { timeout: 3000 });
        else throw Error('INVALID_ACTION');
        // Every mutation invalidates prior refs, including layout changes from a dialog.
        revision++; refs = []; observations.stateChanged();
        return { refreshRequired: true };
      }
      throw Error('UNKNOWN_TOOL');
    } catch (e) {
      metrics.errors++;
      const known = ['NO_PUBLIC_CHECK','FILE_NOT_ALLOWED','NOT_REGULAR_FILE','READ_ONLY_FILE','FILE_TOO_LARGE','MEMORY_DISABLED','MAP_DISABLED','SYMBOL_SEARCH_DISABLED','BROWSER_NOT_AVAILABLE','STALE_SNAPSHOT','UNKNOWN_REF','INVALID_ACTION','UNKNOWN_TOOL'];
      const message = typeof e?.message === 'string' ? e.message : '';
      const code = known.find(code => message === code || message.startsWith(`${code}:`)) ?? 'TOOL_FAILED';
      metrics.errorCodes[code] = (metrics.errorCodes[code] ?? 0) + 1;
      throw e;
    } finally {const ms=performance.now()-started;metrics.durationMs+=ms;if(name==='check')metrics.checkMs+=ms;}
  }
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) { res.writeHead(401).end(); return; }
    if (req.method !== 'POST' || req.url !== '/tool') { res.writeHead(404).end(); return; }
    let body = '';
    try {
      for await (const chunk of req) { body += chunk; if (Buffer.byteLength(body) > 80 * 1024) throw Error('TOO_LARGE'); }
      const { name, args } = JSON.parse(body);
      const result = await execute(name, args);
      res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ result }));
    } catch (e) { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ error: e.message })); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    if (fixture.category === 'browser') {
      if (!playwrightModule) throw Error('Browser trials require --playwright-module; not a pass or a skip disguised as success');
      const { chromium } = await import(playwrightModule);
      browser = await chromium.launch({ headless: true, chromiumSandbox: true, executablePath: browserExecutable });
      page = await browser.newPage({ viewport: { width: 900, height: 700 } });
      // The synthetic page never visits a network origin, opens links or exposes app credentials.
      await page.route('**/*', route => route.abort());
      await page.setContent(fixture.workflow?browserWorkflowHtml:browserHtml);
    }
  } catch (e) { server.close(); if (browser) await browser.close(); throw e; }
  return {
    async context() { return memory ? memory.search({query:fixture.id+' '+fixture.prompt.slice(0,200)}) : null; },
    url: `http://127.0.0.1:${server.address().port}`, token, execute, metrics, browserVersion: browser?.version() ?? null,
    async gradeBrowser() {
      if (!page) return false;
      const state = await page.evaluate(() => ({ oak: Number(document.querySelector('#oak').textContent), pine: Number(document.querySelector('#pine').textContent), saved: window.saved || 0, invalid: window.invalid || 0 }));
      metrics.validationErrors = state.invalid;
      return state.oak === fixture.expected && state.pine === (fixture.expectedPine??5) && state.saved === (fixture.expectedSaves??1)
        && (!['browser-validation','browser-workflow'].includes(fixture.id) || state.invalid >= 1)
        && (!fixture.disturbance || metrics.staleRefusals >= 1);
    },
    async close() { if (browser) await browser.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); },
  };
}
