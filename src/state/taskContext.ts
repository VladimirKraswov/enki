import type { MessagePart } from "../api/types";
import { archiveReference } from '../attachments/archive';
import type { SessionChatState } from "./chatReducer";
import { normalizeLocalPath, isAbsoluteLocalPath, pathIsWithin } from "../util/paths";

/** How a result path appeared in the transcript. A pointer into history, not proof the file exists. */
export type ResultOrigin = "write" | "edit" | "patch" | "link";
export interface ContextFile {
  key: string; name: string; messageID: string; path?: string; mime?: string; url?: string;
  origin?: ResultOrigin; at?: number;
}
export interface ContextSnapshot { sources: ContextFile[]; results: ContextFile[]; runs: Map<string, SubagentRun> }
/** A child session that a `task` tool call in this chat reported starting. */
export interface SubagentRun { sessionID: string; messageID: string; status: "pending" | "running" | "completed" | "error" }

/**
 * Bidirectional overrides and control characters can disguise a name
 * ("report\u202Efdp.exe" displays as "reportexe.pdf"). Show them as replacement marks.
 */
export function safeLabel(value: string, max = 200): string {
  // eslint-disable-next-line no-control-regex
  const clean = value.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "\uFFFD").trim();
  if (!clean) return "Без имени";
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

const validPath = (value: unknown): value is string =>
  typeof value === "string" && !!value.trim() && value.length <= 4096 && !/[\0\r\n]/.test(value);

/** An explicit local-file link target, without line anchors; remote URLs and prose are not files. */
export function linkedPath(target: string): string | null {
  let value = target.trim();
  if (/^file:\/\//i.test(value)) {
    try { value = decodeURIComponent(new URL(value).pathname); } catch { return null; }
    if (/^\/[A-Za-z]:\//.test(value)) value = value.slice(1); // file:///C:/x → C:/x
  } else if (value.includes("%")) {
    try { value = decodeURIComponent(value); } catch { /* a literal percent sign */ }
  }
  value = value.replace(/#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/, "").replace(/(?::\d+){1,2}$/, "");
  return validPath(value) && isAbsoluteLocalPath(value) ? value : null;
}

interface PartFacts {
  outputs: { path: string; origin: ResultOrigin }[];
  subagent?: { sessionID: string; status: SubagentRun["status"] };
}
// Parts are replaced, never mutated, when they change. Caching per part object keeps
// a streaming delta from re-scanning every earlier answer with regular expressions.
const facts = new WeakMap<MessagePart, PartFacts>();
const LINK = /\[[^\]\n]*\]\(<?([^\n)]+?)>?\)/g;
function partFacts(p: MessagePart): PartFacts {
  const cached = facts.get(p);
  if (cached) return cached;
  const out: PartFacts = { outputs: [] };
  if (p.type === "patch") {
    const files = (p as MessagePart & { files?: unknown }).files;
    if (Array.isArray(files)) for (const file of files) if (validPath(file)) out.outputs.push({ path: file, origin: "patch" });
  }
  if (p.type === "tool" && p.state?.status === "completed" && ["write", "edit", "apply_patch"].includes(p.tool || "")) {
    const input = p.state.input as Record<string, unknown> | undefined;
    const path = input?.filePath ?? input?.path;
    if (validPath(path)) out.outputs.push({ path, origin: p.tool === "write" ? "write" : p.tool === "edit" ? "edit" : "patch" });
  }
  if (p.type === "tool" && p.tool === "task" && p.state) {
    const metadata = p.state.metadata as Record<string, unknown> | undefined;
    const id = metadata?.sessionId ?? metadata?.sessionID;
    if (typeof id === "string" && id) out.subagent = { sessionID: id, status: p.state.status };
  }
  if (p.type === "text" && p.text)
    for (const match of p.text.matchAll(LINK)) {
      const path = linkedPath(match[1]);
      if (path) out.outputs.push({ path, origin: "link" });
    }
  facts.set(p, out);
  return out;
}

function appendSources(sources: ContextFile[], part: MessagePart, at: number | undefined): void {
  if (part.type === "file") sources.push({ key: part.id, name: safeLabel(part.filename || "Вложение"), mime: part.mime, url: part.url, messageID: part.messageID, at });
  const archive = archiveReference(part.metadata?.arvelaAttachment);
  if (archive) sources.push({ key: part.id, name: safeLabel(archive.name), mime: "application/zip", url: archive.url, messageID: part.messageID, at });
}

function eachPart(chat: SessionChatState | undefined, includeAssistant: boolean, visit: (part: MessagePart, role: "user" | "assistant", at: number | undefined) => void): void {
  if (!chat) return;
  for (const id of chat.messageOrder) {
    const message = chat.messages[id];
    const role = message?.role;
    if (role !== "user" && !(includeAssistant && role === "assistant")) continue;
    const at = message.time?.created;
    for (const pid of chat.partsByMessage[id] ?? []) {
      const part = chat.parts[pid];
      if (part && !part.ignored) visit(part, role, at);
    }
  }
}

/** Derive attachments, results and task-reported children from the loaded transcript in one pass. */
export function sessionContext(chat?: SessionChatState): ContextSnapshot {
  const sources: ContextFile[] = [], results = new Map<string, ContextFile>();
  const runs = new Map<string, SubagentRun>();
  eachPart(chat, true, (part, role, at) => {
    if (role === "user") { appendSources(sources, part, at); return; }
    const { outputs, subagent } = partFacts(part);
    if (subagent) runs.set(subagent.sessionID, { ...subagent, messageID: part.messageID });
    for (const { path: raw, origin } of outputs) {
      const path = normalizeLocalPath(raw);
      // Re-inserting moves a path to its latest mention.
      results.delete(path);
      results.set(path, { key: path, path, name: safeLabel(path.split("/").filter(Boolean).pop() || path), messageID: part.messageID, origin, at });
    }
  });
  return { sources: sources.reverse(), results: [...results.values()].reverse(), runs };
}

/** Attachment controls don't visit assistant parts while an answer streams. */
export function sessionSources(chat?: SessionChatState): ContextFile[] {
  const sources: ContextFile[] = [];
  eachPart(chat, false, (part, _, at) => appendSources(sources, part, at));
  return sources.reverse();
}

export function projectFile(path: string, directory: string): string | null {
  const root = normalizeLocalPath(directory), clean = normalizeLocalPath(path);
  if (clean.split("/").some(segment => segment === ".." || segment === ".")) return null;
  const absolute = isAbsoluteLocalPath(clean) ? clean : normalizeLocalPath(`${root}/${clean}`);
  if (!pathIsWithin(absolute, root) || absolute === root) return null;
  return absolute.slice(root.length + (root.endsWith("/") ? 0 : 1));
}
