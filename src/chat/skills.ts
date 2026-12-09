import type { MessagePart } from '../api/types';

type UsedSkill = { name: string; title: string };

/** Only a completed tool result is evidence, never model text or proposed input. */
export function usedSkills(parts: readonly MessagePart[]): UsedSkill[] {
  const found = new Map<string, UsedSkill>();
  for (const part of parts) {
    if (part.type !== 'tool' || part.tool !== 'use_skill' || part.state?.status !== 'completed') continue;
    const skill = (part.state.metadata as { enkiSkill?: Partial<UsedSkill> } | null)?.enkiSkill;
    if (typeof skill?.name !== 'string' || skill.name.length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(skill.name)) continue;
    if (!found.has(skill.name)) found.set(skill.name, { name: skill.name,
      title: typeof skill.title === 'string' ? skill.title.slice(0, 80) || skill.name : skill.name });
  }
  return [...found.values()];
}

/** Durable MCP discovery receipts, not ordinary tool calls or MCP result text. */
export function connectedMcp(parts: readonly MessagePart[]): Array<{id: string; title: string}> {
  const found = new Map<string, string>();
  for (const part of parts) {
    if (part.type !== 'tool' || part.tool !== 'connect_mcp' || part.state?.status !== 'completed') continue;
    const link = (part.state.metadata as {enkiMcp?: {id?: unknown; title?: unknown}} | null)?.enkiMcp;
    if (typeof link?.id !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(link.id) || found.has(link.id)) continue;
    found.set(link.id, typeof link.title === 'string' ? link.title.slice(0, 120) || link.id : link.id);
  }
  return [...found].map(([id, title]) => ({id, title}));
}
