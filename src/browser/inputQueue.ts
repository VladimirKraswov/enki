import type { browserInputTarget } from "./view";

export interface BrowserInput { action: string; args: Record<string, unknown> }

/** Native limits (src-tauri/src/browser.rs `panel_tool`). */
export const TEXT_LIMIT_BYTES = 16384;
export const WHEEL_LIMIT = 2000;
const QUEUE_LIMIT = 32;

export const textBytes = (text: string) => new TextEncoder().encode(text).length;
type InputTarget = ReturnType<typeof browserInputTarget>;
const target = (input: BrowserInput) => input.args.expected as InputTarget;
function sameTarget(a: BrowserInput, b: BrowserInput) {
  if (a.args.scopeKey !== b.args.scopeKey) return false;
  if (a.action === 'wheel' && (a.args.x !== b.args.x || a.args.y !== b.args.y)) return false;
  const first = target(a), next = target(b);
  if (a.action === "wheel" && first?.geometryRevision !== undefined && next?.geometryRevision !== undefined)
    return first.geometryRevision === next.geometryRevision && first.instanceId === next.instanceId
      && first.pageId === next.pageId && first.url === next.url && first.width === next.width && first.height === next.height;
  return JSON.stringify(first) === JSON.stringify(next);
}

/**
 * Manual panel input, executed strictly in order and never retried. Typing or
 * scrolling that has not started yet is merged into the waiting action of the same
 * kind and page, so a trackpad or a fast typist cannot flood the browser queue the
 * agent shares. Anything beyond the bound is refused rather than delayed for minutes.
 */
export class InputQueue {
  private waiting: BrowserInput[] = [];
  private running = false;

  constructor(private run: (input: BrowserInput) => Promise<void>, private limit = QUEUE_LIMIT,
    private wheelBatchMs = 0) {}

  /** False when the input was refused because too much is already waiting. */
  push(input: BrowserInput): boolean {
    const next = { action: input.action, args: { ...input.args } };
    const tail = this.waiting[this.waiting.length - 1];
    if (tail && tail.action === next.action && sameTarget(tail, next)) {
      if (next.action === 'drag' && next.args.phase === 'move' && tail.args.phase === 'move' && tail.args.gesture === next.args.gesture) {
        tail.args = next.args;
        return true;
      }
      if (next.action === "text") {
        const text = String(tail.args.text ?? "") + String(next.args.text ?? "");
        if (textBytes(text) <= TEXT_LIMIT_BYTES) { tail.args.text = text; return true; }
      } else if (next.action === "wheel") {
        const dx = Number(tail.args.dx ?? 0) + Number(next.args.dx ?? 0);
        const dy = Number(tail.args.dy) + Number(next.args.dy);
        if (Math.abs(dx) <= WHEEL_LIMIT && Math.abs(dy) <= WHEEL_LIMIT) {
          if (tail.args.dx !== undefined || next.args.dx !== undefined) tail.args.dx = dx;
          tail.args.dy = dy;
          return true;
        }
      }
    }
    if (this.waiting.length >= this.limit) return false;
    this.waiting.push(next);
    void this.drain();
    return true;
  }

  /** Drop everything not yet started (connection or page context changed). */
  clear() { this.waiting = []; }

  clearWhere(predicate: (input: BrowserInput) => boolean) { this.waiting = this.waiting.filter(input => !predicate(input)); }

  hasWaiting(action: string) { return this.waiting.some(input => input.action === action); }

  private async drain() {
    if (this.running) return;
    this.running = true;
    try {
      while (this.waiting.length) {
        const head = this.waiting[0];
        if (this.wheelBatchMs && head.action === "wheel" && target(head)?.geometryRevision !== undefined) {
          await new Promise(resolve => setTimeout(resolve, this.wheelBatchMs));
          if (this.waiting[0] !== head) continue;
        }
        const input = this.waiting.shift()!;
        try { await this.run(input); } catch { /* `run` reports its own errors; a failed action is never replayed */ }
      }
    } finally { this.running = false; }
  }
}
