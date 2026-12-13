import path from "node:path";
import {validProfiles,type HarnessProfile} from '../harness-profile.ts';
import type { DefaultPolicy } from "../interaction/access.ts";

export interface RuntimeSettings {
  harnessProfiles?: HarnessProfile[];
  defaultPolicy: DefaultPolicy;
  /** Explicit extension files loaded in addition to Enki's own (no ambient discovery). */
  extensionPaths: string[];
  /** Explicit skill files/directories of THIS host (owner-chosen; never discovered). */
  skillPaths?: string[];
  /** Explicit prompt-template files/directories of THIS host (owner-chosen; never discovered). */
  promptPaths?: string[];
  /** Explicit LOCAL Pi package folders of THIS host (owner-chosen; never
   * discovered, downloaded or installed). Their extensions are trusted code
   * because the owner configured them; see plugin-ui/local-packages.ts. */
  packagePaths?: string[];
  /** Wire-compatible field. Owner ~/.pi/agent resources are never loaded
   * implicitly, so the effective (and stored) value is always false. */
  useUserPiResources: boolean;
  /** Wire-compatible field. Ambient agentDir/project discovery is always off
   * (ResourceSpec is explicit), so the effective value is always true. */
  noDiscoveredExtensions: boolean;
  gitProgram: string | null;
  compaction: { enabled: boolean; reserveTokens?: number; keepRecentTokens?: number; triggerRatio?: number };
  /** Explicit SDK retry policy override; absent means the imported/default
   * policy. Tests use { enabled: false } for a deterministic failure path. */
  retry?: { enabled?: boolean; maxRetries?: number; baseDelayMs?: number };
  /** The managed browser is opt-in in Enki's settings; its tools load only when on. */
  browserEnabled: boolean;
  /** Persisted LSP switch: when off, the configured language servers are not loaded. */
  lspEnabled: boolean;
}

/** The only resource-discovery policy the runtime implements (see resources()). */
export const EFFECTIVE_DISCOVERY = Object.freeze({ useUserPiResources: false, noDiscoveredExtensions: true });
export const DEFAULT_SETTINGS: RuntimeSettings = {
  defaultPolicy: "ask", extensionPaths: [], skillPaths: [], promptPaths: [], packagePaths: [], useUserPiResources: false, noDiscoveredExtensions: true, gitProgram: null,
  compaction: { enabled: true }, browserEnabled: false, lspEnabled: true,
};

/** At most 64 absolute host paths without NUL (optional lists may be absent). */
const explicitPaths = (value: unknown, optional = false): boolean => (optional && value === undefined)
  || (Array.isArray(value) && value.length <= 64 && value.every((p) => typeof p === "string" && path.isAbsolute(p) && !p.includes("\0")));

export interface ResourcePathStatus { path: string; present: boolean }

export function validSettings(value: unknown): value is RuntimeSettings {
  if (!value || typeof value !== "object") return false;
  const s = value as RuntimeSettings;
  return (s.harnessProfiles===undefined||validProfiles(s.harnessProfiles)) && ["ask", "read", "full"].includes(s.defaultPolicy) && explicitPaths(s.extensionPaths)
    && explicitPaths(s.skillPaths, true) && explicitPaths(s.promptPaths, true) && explicitPaths(s.packagePaths, true) && typeof s.useUserPiResources === "boolean"
    && typeof s.noDiscoveredExtensions === "boolean" && (s.gitProgram === null || (typeof s.gitProgram === "string" && path.isAbsolute(s.gitProgram)))
    && !!s.compaction && typeof s.compaction.enabled === "boolean" && !('thresholds' in s.compaction) && typeof s.browserEnabled === "boolean" && typeof s.lspEnabled === "boolean";
}
