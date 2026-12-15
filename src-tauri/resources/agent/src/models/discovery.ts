import { catalogueRequest, type SdkModelRuntime } from '../sdk/adapter.ts';
import { readCatalogueJson } from './access.ts';

const record = (x: unknown): x is Record<string,unknown> => !!x && typeof x === 'object' && !Array.isArray(x);
/** Accept IDs, explicit text/image inputs and bounded standard context windows. Never enable extended context implicitly. */
export async function discoverConfigured(runtime: SdkModelRuntime, original: string, signal: AbortSignal, request = fetch) {
  const errors: string[] = []; let changed = false;
  const root: unknown = original ? JSON.parse(original) : null;
  if (!record(root) || !record(root.providers)) return { content:original, errors };
  for (const [provider,p] of Object.entries(root.providers)) {
    if (!record(p) || !['openai-responses','openai-completions'].includes(String(p.api)) || typeof p.baseUrl !== 'string' || !Array.isArray(p.models)) continue;
    try {
      const url = new URL(p.baseUrl);
      if (url.username || url.password || url.search || url.hash || !(url.protocol === 'https:' || url.protocol === 'http:' && ['127.0.0.1','[::1]','localhost'].includes(url.hostname))) continue;
      const model = runtime.getModels(provider).find(m => m.api === p.api && m.baseUrl === p.baseUrl && p.models instanceof Array && p.models.some(row => record(row) && row.id === m.id && !row.headers && !row.baseUrl));
      if (!model || record(p.modelOverrides) && p.modelOverrides[model.id]) continue;
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(12000)]);
      const auth = await catalogueRequest(runtime,model,deadline);
      if (!auth || new URL(auth.baseURL).href !== url.href) continue;
      url.pathname = url.pathname.replace(/\/+$/,'') + '/models';
      const data = await readCatalogueJson(url,auth.headers,deadline,request);
      if (!record(data) || !Array.isArray(data.data) || data.data.length > 16000) throw Error();
      const ids = new Set([...runtime.getModels(provider).map(m=>m.id),...p.models.filter(record).map(m=>m.id)]);
      const entries = new Map(p.models.filter(record).map(m=>[m.id,m]));
      // If every explicitly configured sibling agrees on an output ceiling,
      // a missing one on a newly discovered or older entry is an omission, not
      // a reason to fall back to the SDK's smaller 16k summary allowance.
      // Explicit values and providers with differing limits stay untouched.
      const declared = [...new Set(p.models.filter(record)
        .filter(m=>!m.baseUrl&&!m.headers&&(m.api===undefined||m.api===p.api))
        .map(m=>m.maxTokens).filter(n=>typeof n==='number'&&Number.isSafeInteger(n)&&n>0))];
      const sharedOutput = declared.length===1 ? declared[0] : undefined;
      for (const row of data.data) {
        if (!record(row) || typeof row.id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.:/@+-]{0,199}$/.test(row.id) || row.id in Object.prototype) continue;
        if (!ids.has(row.id)) {
          const entry = {id:row.id};
          ids.add(row.id); p.models.push(entry); entries.set(row.id,entry); changed=true;
        }
        const entry = entries.get(row.id), window = row.context_window;
        if (!entry || entry.baseUrl || entry.headers || entry.api && entry.api !== p.api ||
            record(p.modelOverrides) && p.modelOverrides[row.id]) continue;
        if(!('maxTokens' in entry) && sharedOutput!==undefined){entry.maxTokens=sharedOutput;changed=true;}
        const inputs=row.input_modalities;
        if(!('input' in entry)&&Array.isArray(inputs)&&inputs.includes('text')&&inputs.includes('image')){
          entry.input=['text','image'];changed=true;
        }
        if('contextWindow' in entry)continue;
        if (typeof window !== 'number' || !Number.isSafeInteger(window) || window < 4096 || window > 2_097_152 ||
            window <= (typeof entry.maxTokens === 'number' ? entry.maxTokens : 16384) ||
            typeof row.max_context_window === 'number' && window > row.max_context_window) continue;
        entry.contextWindow = window; changed=true;
      }
    } catch { signal.throwIfAborted(); errors.push(`${provider}: не удалось прочитать каталог моделей`); }
  }
  return {content:changed ? JSON.stringify(root,null,2)+'\n' : original, errors};
}
