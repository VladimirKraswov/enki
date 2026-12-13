import type { MessagePart } from '../api/types';

export type ToolActivityGroup = { kind: 'tools'; parts: MessagePart[]; label: string } | { kind: 'part'; part: MessagePart };

const editTools = new Set(['edit', 'write', 'patch', 'apply_patch', 'str_replace_editor']);
const readTools = new Set(['read', 'grep', 'find', 'glob', 'list_files']);

type Category = 'edit' | 'read' | 'command' | 'skill';
function category(part: MessagePart): Category {
  const tool = (part.tool ?? '').toLowerCase();
  if (tool === 'use_skill' || tool === 'connect_mcp') return 'skill';
  if (editTools.has(tool) || /edit|write|patch/.test(tool)) return 'edit';
  if (readTools.has(tool) || /read|grep|search|find|glob/.test(tool)) return 'read';
  return 'command';
}

function groupLabel(parts: MessagePart[]): string {
  const kinds = new Set(parts.map(category));
  const title = kinds.size > 1 ? 'Действия' : kinds.has('edit') ? 'Изменил файлы' : kinds.has('read') ? 'Прочитал файлы' : kinds.has('skill') ? 'Подключение возможностей' : 'Выполнил команды';
  return `${title} · ${parts.length}`;
}

/** Group consecutive tool events while retaining their original order and details. */
export function groupToolActivities(parts: MessagePart[]): ToolActivityGroup[] {
  const out: ToolActivityGroup[] = [];
  let pending: MessagePart[] = [];
  const flush = () => {
    if (pending.length) out.push({ kind: 'tools', parts: pending, label: groupLabel(pending) });
    pending = [];
  };
  for (const part of parts) {
    if (part.type === 'tool') pending.push(part);
    else { flush(); out.push({ kind: 'part', part }); }
  }
  flush();
  return out;
}

// Display only observed events. Never summarize stdout, commands or model reasoning.
export function latestCheckpoint(parts: MessagePart[]): string | undefined {
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i];
    if (part.type !== 'tool' || part.state?.status !== 'completed') continue;
    const tool = part.tool;
    if (tool === 'read' || tool === 'edit' || tool === 'write' || tool === 'safe_edit') {
      const input = part.state.input;
      const path = input && typeof input === 'object' && 'path' in input ? input.path : undefined;
      const name = typeof path === 'string' ? path.split(/[\\/]/).pop() : undefined;
      const label = tool === 'read' ? 'Прочитан файл' : 'Изменён файл';
      return name && /^[\p{L}\p{N}_.() -]{1,64}$/u.test(name) ? `${label}: ${name}` : label;
    }
    if (tool === 'bash' || tool === 'powershell') return 'Получен результат команды';
    return 'Получен результат инструмента';
  }
}

export function toolActivitySummary(parts: MessagePart[]): string[] {
  const totals = new Map<Category, number>([['edit', 0], ['read', 0], ['command', 0], ['skill', 0]]);
  for (const part of parts) if (part.type === 'tool') totals.set(category(part), totals.get(category(part))! + 1);
  return ([
    ['edit', 'Изменил файлы'],
    ['read', 'Прочитал файлы'],
    ['command', 'Выполнил команды'],
    ['skill', 'Подключение возможностей'],
  ] as const).flatMap(([kind, label]) => {
    const count = totals.get(kind)!;
    return count ? [`${label}${count > 1 ? ` · ${count}` : ''}`] : [];
  });
}
