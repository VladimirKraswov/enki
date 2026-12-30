import {retryHub} from '../hub/retry';
import { capabilityNative } from "../capabilities/integration";
import { hubOrigin } from "../hub/identity";
import { validStatus, type SwitchStatus } from "./services";

export interface HubRoute { service: string; label: string; providerID: string; modelID: string; agent: string; target: string }
export interface ModelHubTransport {
  identity(): Promise<string | null>;
  request<T>(path: string, body: unknown | undefined, scope: string): Promise<T>;
}
const nativeTransport: ModelHubTransport = {
  async identity() {
    const config = await capabilityNative<{enabled: boolean; endpoint: string; certificate: string}>("hub_config", {config: null, key: null, expected: null});
    return config.enabled && config.endpoint ? hubOrigin(config) : null;
  },
  request: (path, body, scope) => capabilityNative("hub_request", {path: `model-services/${path}`, body: body ?? null, expected: scope}),
};
const CACHE = "arvela.model-coordinator.v1";
export function switchDetail(state:SwitchStatus,context?:string){
  const by=state.initiator;
  if(!by||typeof by.device!=='string'||typeof by.local!=='boolean')return 'Общая видеокарта. Отправка возобновится после проверки модели.';
  const session=typeof by.session==='string'&&/^[a-f0-9]{8}$/i.test(by.session)?by.session:'';
  const kind=by.kind==='timer'?'По таймеру':by.kind==='select'?'Выбор модели':by.kind==='queue'?'Из очереди':by.kind==='compact'?'Сжатие контекста':'Запрос модели';
  const chat=session?by.local&&context?.startsWith(session)?' · этот чат':` · ${by.local?'другой чат':'чат'} ${session}`:'';
  return `${kind}${chat} · ${by.device.slice(0,80)}. Общая видеокарта.`;
}

/**
 * Display + explicit probes of the Hub model catalog. The Enki Runtime owns
 * Hub readiness and the WHOLE-TURN reservation (runtime models/hub.ts); the
 * window never takes a run lease. An explicit blank-draft choice can warm
 * a route with a select-only ticket; startup and observation cannot. Reservations an older
 * window cached in localStorage are ignored (the Hub expires them) and never
 * start native control just because the UI loaded.
 */
export class HubModelServices {
  private recoveries = new Map<symbol, string>();
  private routes: HubRoute[] = [];
  private knownRoutes: HubRoute[] = [];
  private scope = "";
  private states = new Map<string, SwitchStatus>();
  private listeners = new Set<() => void>();
  private refreshing?: Promise<void>;
  private generation = 0;
  private enabled = false;
  constructor(private transport: ModelHubTransport = nativeTransport) {}
  subscribe(fn: () => void) { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; }
  private emit() { this.listeners.forEach(fn => fn()); }
  configuredRoutes(): readonly HubRoute[] { return this.routes; }
  configured() { return this.enabled; }
  private shared = new Map<string,SwitchStatus>();
  private residents = new Map<string,string>();
  private activity = new Map<string,string>();
  mismatch(provider:string,model:string,agent:string) {
    const route=this.routes.find(r=>r.providerID===provider&&r.modelID===model&&r.agent===agent);
    if(!route||this.shared.has(route.service))return;
    const target=this.residents.get(route.service);
    if(!target||target===route.target)return;
    const active=this.routes.find(r=>r.service===route.service&&r.agent===agent&&r.target===target);
    return {target,active,activity:this.activity.get(route.service)};
  }
  private warming = new Set<string>();
  private timer?: ReturnType<typeof setTimeout>;
  private observing = false;
  connectionChanged() { this.generation++; this.refreshing = undefined; this.recoveries.clear(); this.residents.clear(); this.shared.clear(); this.warming.clear(); this.states.clear(); this.routes=[]; this.knownRoutes=[]; this.scope=''; this.emit(); }
  /** A model the Hub has ever routed stays Hub-owned for display (never "direct"). */
  route(providerID: string, modelID: string, agent?: string) {
    return [...this.routes, ...this.knownRoutes].find(r => r.providerID === providerID && r.modelID === modelID && (!agent || r.agent === agent));
  }
  status(providerID: string, modelID: string, context?: string, agent?: string) {
    const route = this.route(providerID, modelID, agent);
    if (!route) return;
    const shared=this.shared.get(route.service);
    const state = shared?.initiator && ['loading','warming','unloading','draining'].includes(shared.phase)
      ? {...shared,detail:switchDetail(shared,context)} : shared ?? this.states.get(this.stateKey(route, context));
    const notices = [...this.recoveries.values()];
    const detail = notices[notices.length - 1];
    return detail ? {schema: 1 as const, operation_id: null, active_model: null, target_model: route.target,
      elapsed_seconds: 0, active_requests: 0, loader: null, error: null, ...state, phase: 'reconnecting', ready: false, detail} : state;
  }
  private async request<T>(path: 'catalog', body: unknown, scope: string): Promise<T> {
    const generation = this.generation, token = Symbol();
    const current = () => {
      if (generation !== this.generation || scope !== this.scope) throw new Error('Подключение Hub изменилось; повтор отменён.');
    };
    try {
      return await retryHub(() => this.transport.request<T>(path, body, scope), {
        safe: true, current,
        onRetry: (attempt,total) => { this.recoveries.set(token, `Восстанавливаем связь с Hub: попытка ${attempt} из ${total}.`); this.emit(); },
      });
    } finally { if (this.recoveries.delete(token)) this.emit(); }
  }
  private stateKey(route: HubRoute, context?: string) { return JSON.stringify([route.agent, route.providerID, route.modelID, context ?? "@selection"]); }
  private publish(route: HubRoute, value: SwitchStatus, context?: string) {
    if (!validStatus(value)) throw new Error("Hub вернул неподдерживаемый статус модели.");
    this.states.set(this.stateKey(route, context), value); this.emit();
  }
  private save() {
    try { localStorage.setItem(CACHE, JSON.stringify({scope: this.scope, routes: this.knownRoutes})); }
    catch { /* The cache only speeds up display; the runtime keeps its own routes. */ }
  }
  refresh(): Promise<void> {
    if (this.refreshing) return this.refreshing;
    const task = this.load(); this.refreshing = task;
    void task.finally(() => { if (this.refreshing === task) this.refreshing = undefined; }).catch(() => {});
    return task;
  }
  private async load() {
    const generation = this.generation;
    const scope = await this.transport.identity();
    if (generation !== this.generation) throw new Error("Подключение Hub изменилось.");
    this.enabled = !!scope;
    if (!scope) throw new Error("Подключите Hub для переключения этой модели.");
    if (scope !== this.scope) {
      this.scope = scope; this.routes = []; this.knownRoutes = []; this.states.clear(); this.residents.clear(); this.shared.clear();
      try {
        // Routes only. Cached leases/pending keys of older windows are ignored.
        const cache = JSON.parse(localStorage.getItem(CACHE) || "null");
        if (cache?.scope === scope && Array.isArray(cache.routes)) {
          this.routes = cache.routes.filter(validRoute);
          this.knownRoutes = this.routes;
        }
      } catch { /* Corrupt cache grants nothing; the fresh Hub catalog is required. */ }
    }
    const catalog = await this.request<{schema: number; routes: HubRoute[]}>("catalog", undefined, scope);
    if (catalog.schema !== 1 || !Array.isArray(catalog.routes) || !catalog.routes.every(validRoute))
      throw new Error("Hub вернул неподдерживаемый каталог сервисов.");
    if (this.scope !== scope || generation !== this.generation) throw new Error("Подключение Hub изменилось.");
    this.knownRoutes = [...this.knownRoutes.filter(old => !catalog.routes.some(r => r.providerID === old.providerID && r.modelID === old.modelID && r.agent === old.agent)), ...catalog.routes];
    this.routes = catalog.routes; this.save(); this.emit();
  }
  // Inspect shared GPUs only. No run ticket, load, reconnect replay or per-chat polling.
  start() {
    if(this.observing)return;
    this.observing=true;
    const tick=async()=>{
      if(!this.observing)return;
      const generation=this.generation;
      const seen=new Set<string>();
      for(const route of this.routes){
        const {service,providerID,modelID,agent}=route;
        if(!['rtx5090','v100-images'].includes(service)||seen.has(service)||this.warming.has(service))continue;
        seen.add(service);
        const before=this.shared.get(service);
        const current=()=>generation===this.generation&&this.observing&&!this.warming.has(service)&&before===this.shared.get(service);
        try{
          const state=await this.transport.request<SwitchStatus>('inspect',{providerID,modelID,agent},this.scope);
          if(!current())continue;
          if(!validStatus(state))throw Error('status');
          if(['loading','warming','unloading','draining'].includes(state.phase)&&!state.ready){
            this.shared.set(service,{...state,detail:'Общая видеокарта. Отправка возобновится после проверки модели.'});this.emit();
          }else if(state.ready&&state.phase==='ready'&&state.active_model&&state.active_model===state.target_model&&((service==='v100-images'&&state.active_model==='comfyui')||this.routes.some(r=>r.service===service&&r.target===state.active_model))){
            const a=state.activity;
            const activity=a?.images?'Идёт генерация изображений':a?.other?'Модель используется на другом устройстве':a?.running?'Модель используется в другом чате':a?.waiting?'Есть очередь на переключение':'';
            const changed=this.residents.get(service)!==state.active_model||this.activity.get(service)!==activity;
            this.activity.set(service,activity);
            this.residents.set(service,state.active_model);
            if(this.shared.delete(service)||changed)this.emit();
          }else if(service==='v100-images' && state.phase==='unloaded' && !state.ready){
            const changed=this.residents.get(service)!=='unloaded';
            this.residents.set(service,'unloaded');this.activity.delete(service);
            if(this.shared.delete(service)||changed)this.emit();
          }else if(state.phase==='failed'){
            this.shared.set(service,{...state,error:state.error||'Модель не загрузилась. Повторите выбор.'});this.emit();
          }
        }catch{if(current()&&this.residents.delete(service))this.emit();if(current()&&before&&!before.ready){this.shared.set(service,{...before,phase:'reconnecting',detail:'Ожидаем подтверждение от Hub…'});this.emit();}}
      }
      if(this.observing)this.timer=setTimeout(tick,this.shared.size?1200:3500);
    };
    void this.refresh().catch(()=>{}).then(tick);
  }
  dispose() { this.observing=false;clearTimeout(this.timer);this.connectionChanged(); }
  async warmDraft(providerID:string,modelID:string,agent:string,signal?:AbortSignal){
    const route=this.routes.find(r=>r.agent===agent&&r.providerID===providerID&&r.modelID===modelID);
    if(!route||!['rtx5090','v100-images'].includes(route.service))return;
    const {service,target}=route,scope=this.scope,generation=this.generation;
    if(this.warming.has(service))throw Error('Уже идёт выбор модели.');
    this.warming.add(service);
    const start=Date.now();let ticket:string|null=null,confirmed=false;
    this.shared.set(service,{schema:1,phase:'checking',active_model:null,target_model:target,ready:false,operation_id:null,elapsed_seconds:0,active_requests:0,error:null,loader:null});this.emit();
    const guard=()=>{signal?.throwIfAborted();if(generation!==this.generation||Date.now()-start>32*60_000)throw Error('Подтверждение Hub не получено.');};
    try{
      guard();let state=await this.transport.request<SwitchStatus>('prepare',{providerID,modelID,agent,requestKey:crypto.randomUUID(),mode:'select'},scope);
      for(;;){
        if(!validStatus(state)||!state.operation_id||state.target_model!==target||(ticket&&ticket!==state.operation_id))throw Error('Hub вернул другую заявку.');
        ticket=state.operation_id;guard();
        if(state.error||state.phase==='failed')throw Error(state.error||'Не удалось загрузить модель.');
        if(state.ready){
          if(state.phase!=='ready'||state.active_model!==target)throw Error('Hub подтвердил другую модель.');
          this.activity.delete(service);this.residents.set(service,target);confirmed=true;ticket=null;return;
        }
        this.shared.set(service,state);this.emit();
        await new Promise(resolve=>setTimeout(resolve,800));guard();
        state=await this.transport.request<SwitchStatus>('status',{ticket},scope);
      }
    }finally{
      if(ticket)await this.transport.request('release',{ticket},scope).catch(()=>{});
      if(generation===this.generation){
        this.warming.delete(service);
        const last=this.shared.get(service);
        if(confirmed||!last)this.shared.delete(service);
        else this.shared.set(service,{...last,phase:'reconnecting',detail:'Ожидаем подтверждение от Hub…'});
        this.emit();
      }
    }
  }
  /** Explicit, read-only readiness probe of one routed model ("inspect" never reserves). */
  async check(providerID: string, modelID: string, agent: string) {
    await this.refresh();
    const route = this.route(providerID, modelID, agent);
    if (!route) throw new Error("У модели нет привязки к Hub.");
    const state = await this.transport.request<SwitchStatus>("inspect", {providerID, modelID, agent}, this.scope);
    this.publish(route, state);
    // A failed loader is terminal for this probe and is reported as such
    // (never as "not ready yet"); the check does not retry or select.
    if (state.error || state.phase === "failed")
      throw new Error(state.error ? `Hub сообщил об ошибке загрузки модели: ${state.error.slice(0, 300)}` : "Hub сообщил об ошибке загрузки модели.");
    if (!state.ready || state.phase !== "ready" || state.active_model !== route.target)
      throw new Error("Сервис доступен, но эта модель сейчас не готова.");
  }
}
function validRoute(value: unknown): value is HubRoute {
  if (!value || typeof value !== "object") return false;
  const r = value as HubRoute;
  return [r.service, r.label, r.providerID, r.modelID, r.target].every(v => typeof v === "string" && v.length > 0 && v.length <= 200)
    && (r.agent === "opencode" || r.agent === "pi");
}
