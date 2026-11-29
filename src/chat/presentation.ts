import type { MessagePart } from '../api/types';
import type { AppState } from '../state/types';

/** Reducer slots are mutable. Copy references only when the selected parts change. */
export function selectedMessageParts(sessionId: string, messageIds: readonly string[]) {
  let parts: MessagePart[] = [];
  return (s: AppState) => {
    const slot = s.chat.sessions[sessionId];
    let next: MessagePart[] | undefined;
    let index = 0;
    for (const id of messageIds) {
      const keys = slot?.partsByMessage[id];
      if (!keys) continue;
      for (const key of keys) {
        const part = slot!.parts[key];
        if (!part) continue;
        if (!next && part !== parts[index]) next = parts.slice(0, index);
        next?.push(part);
        index++;
      }
    }
    if (next) parts = next;
    else if (index !== parts.length) parts = parts.slice(0, index);
    return parts;
  };
}

function waitingIn(requests: Record<string, {sessionID: string}> | undefined, sessionId: string): boolean {
  for (const key in requests) if (requests[key].sessionID === sessionId) return true;
  return false;
}

export function partsPresentation(
  sessionId: string, messageIds: readonly string[],
  status: () => string | undefined, connected: (s: AppState) => boolean,
) {
  const select = selectedMessageParts(sessionId, messageIds);
  return (s: AppState) => ({
    parts: select(s), status: status(), connected: connected(s),
    waitingForUser: waitingIn(s.chat.permissions, sessionId) || waitingIn(s.chat.questions, sessionId),
  });
}
