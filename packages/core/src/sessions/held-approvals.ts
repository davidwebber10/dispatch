/**
 * Permission requests of an automation run (`claude --print`), held for the person.
 *
 * Such a run has no prompt and no `can_use_tool` channel: with nobody to answer, Claude Code denies the request and
 * goes on. Its PermissionRequest hook (providers/claude-code.ts runnerSettings) hands the request to the daemon
 * instead, and the CLI waits for the hook's answer. The request is held here, shows as the thread's pending permission
 * (SessionService.getPendingPermission), and the person's answer becomes the hook's output. Nothing here answers by
 * itself: a request ends with the person's answer, or when the run ends.
 */
import { randomUUID } from 'node:crypto';
import type { PendingPermission } from '../structured/manager.js';

interface Held { pending: PendingPermission; resolve: (output: object | null) => void }

/** The PermissionRequest hook output for an answer. */
export function permissionRequestOutput(allow: boolean, message?: string): object {
  return { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: allow ? { behavior: 'allow' } : { behavior: 'deny', message: message || 'Denied' } } };
}

export class HeldApprovals {
  private readonly held = new Map<string, Held[]>();
  /** The request in front of the person changed: `front` is the one that waits now, or null when none does. */
  onChange?: (terminalId: string, front: PendingPermission | null) => void;
  /** The CLI stopped waiting before the person answered. It denies the call and goes on, so the run must say so. */
  onLost?: (terminalId: string, lost: PendingPermission) => void;

  /** Hold one request. `output` settles with the hook's output; `drop` lets it go (the hook's connection closed). */
  hold(terminalId: string, payload: { tool_name?: unknown; tool_input?: unknown }): { output: Promise<object | null>; drop: () => void } {
    const pending: PendingPermission = { requestId: `held-${randomUUID()}`, toolName: typeof payload.tool_name === 'string' ? payload.tool_name : 'tool', input: payload.tool_input };
    let resolve!: (output: object | null) => void;
    const output = new Promise<object | null>((r) => { resolve = r; });
    const list = this.held.get(terminalId) ?? [];
    list.push({ pending, resolve });
    this.held.set(terminalId, list);
    if (list.length === 1) this.onChange?.(terminalId, pending);
    return { output, drop: () => { if (this.settle(terminalId, pending.requestId, null)) this.onLost?.(terminalId, pending); } };
  }

  front(terminalId: string): PendingPermission | null { return this.held.get(terminalId)?.[0]?.pending ?? null; }

  /** The person's answer. The request must be named and must be the one in front: it is the one the card showed. */
  answer(terminalId: string, requestId: string, allow: boolean, message?: string): boolean {
    if (!requestId || this.front(terminalId)?.requestId !== requestId) return false;
    return this.settle(terminalId, requestId, permissionRequestOutput(allow, message));
  }

  private settle(terminalId: string, requestId: string, output: object | null): boolean {
    const list = this.held.get(terminalId);
    const i = list?.findIndex((h) => h.pending.requestId === requestId) ?? -1;
    if (!list || i < 0) return false;
    const [h] = list.splice(i, 1);
    if (!list.length) this.held.delete(terminalId);
    h.resolve(output);
    if (i === 0) this.onChange?.(terminalId, this.front(terminalId));
    return true;
  }
}
