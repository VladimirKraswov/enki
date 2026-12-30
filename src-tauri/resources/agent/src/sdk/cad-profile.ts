import type { SdkSession } from './adapter.ts';

type Route = {provider:string; id:string; api:string};
export const cadRoute = (model?: Route) => model?.provider === 'local-qwen4' &&
  model.id === 'cad-engineer' && model.api === 'openai-completions';

// Only project the active loadout. Never persist a smaller SDK loadout in the
// transcript or activate tools that the owner disabled for this chat.
const core = new Set(['read','write','edit','bash','question','use_skill','connect_mcp','recall_image','get_goal','update_goal']);
const freecad = new Set(['get_rpc_status','list_documents','create_document','get_view','get_objects','get_object',
  'execute_code','execute_code_async','get_async_status','execute_code_headless','reload_document']);
export function cadTool(name: string) {
  return core.has(name) || (name.startsWith('mesh_freecad_inspect_') && name !== 'mesh_freecad_inspect_manufacturing_check') ||
    (name.startsWith('mesh_freecad_') && freecad.has(name.slice('mesh_freecad_'.length)));
}

export function cadPayload(model: Route, payload: unknown): unknown {
  if (!cadRoute(model) || !payload || typeof payload !== 'object' || !('tools' in payload) || !Array.isArray(payload.tools)) return payload;
  const tools = payload.tools.filter(tool => typeof tool?.function?.name === 'string' && cadTool(tool.function.name));
  const copy = {...payload} as Record<string, unknown>;
  if (tools.length) copy.tools = tools;
  else delete copy.tools;
  const choice = copy.tool_choice;
  if (!tools.length || (choice && typeof choice === 'object' && 'function' in choice &&
      !tools.some(t => t.function.name === (choice.function as {name?:string} | null)?.name))) delete copy.tool_choice;
  return copy;
}

// A large source normally keeps 20k recent tokens, which alone can fill the
// remaining CAD window. Limit only the tail of this manual SDK compaction.
export async function compactForTarget(session: SdkSession, target: Route, room: number) {
  if (!cadRoute(target)) return session.compact();
  const settings = session.settingsManager;
  const previous = settings.getCompactionSettings(session.model);
  const keepRecentTokens = Math.min(previous.keepRecentTokens, 1024, Math.max(0, Math.floor(room / 5)));
  try {
    settings.applyOverrides({compaction:{keepRecentTokens}});
    return await session.compact('Краткая передача CAD-инженеру, до 2500 символов. Сохрани цель, подтверждённые размеры с единицами, ограничения, файлы, проверенный результат и следующий шаг. Не придумывай размеры.');
  } finally {
    settings.applyOverrides({compaction:{keepRecentTokens:previous.keepRecentTokens}});
  }
}
