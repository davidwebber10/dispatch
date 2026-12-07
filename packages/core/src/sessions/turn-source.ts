// packages/core/src/sessions/turn-source.ts
// Who started the turn a thread runs now (capability `turn-source-v1`).
//
// The daemon sends the answer to the host on every company-tools call and every model-relay call, in
// the header `x-dispatch-turn-source` (docs/headless-api.md section 8). The host uses it to decide
// what a call may do WITHOUT asking the person: a grant like "always allow" belongs to the person's
// own turns, never to a turn another thread, an automation or the daemon started.
//
// Values:
//   user          the owner's own words: POST /api/terminals/:id/message with `source: "user"` from
//                 the owner's credential (the person's view, or the host's router on the person's
//                 behalf), or the owner typing a line into a CLI thread
//   thread:<id>   a message from another thread's key (message_thread, message_agent, spawn_agent)
//   chat          a message from Chat's key
//   viewer        a message from a person a thread is shared with (not the owner)
//   automation    any turn of a thread that a host's automation run started (origin kind automation)
//   system        everything else: the daemon's own sends (notices, watches, recaps, resumes, a
//                 queued task, an answer it gives for an automation), a turn the harness began by
//                 itself (a finished subagent, a background task), and any thread the daemon has no
//                 record for (for example after a restart)
//
// The header comes from the daemon's own record, never from the caller: a thread key cannot set it,
// and `source: "user"` in a body counts only with the owner's credential.
//
// How a turn is followed. Each send that can start a turn adds its source to a queue of the thread.
// The turn that runs consumes the head of the queue when it settles (the thread leaves `working` for
// idle, done or error; a question or an approval mid-turn is not a settle). While the queue holds
// more than one entry, a harness may fold the queued messages into the running turn, so the source
// of the turn now is the LEAST trusted entry: `user` only when every entry is `user`. When a harness
// folds two messages into one turn the queue keeps one stale entry, which the next settle removes; a
// stale entry can only make a later turn count as less trusted, never as more.
//
// === AGENT NOTES ===
// - A new way to put input into a thread must call `TurnSources.mark` (through SessionService) with
//   its own source. A send that does not mark leaves the queue alone; the turn it starts then counts
//   as `system` only when the queue is empty, so an unmarked send can ride a person's open turn. Keep
//   every daemon send on ThreadMessages, which marks `system` by default.
// - Never derive `user` from anything a key principal sent.

export type TurnSource = 'user' | `thread:${string}` | 'chat' | 'viewer' | 'automation' | 'system';

export const TURN_SOURCE_HEADER = 'x-dispatch-turn-source';

const QUEUE_CAP = 32;

/** The least trusted of a list: `user` only when every entry is `user`. */
function leastTrusted(list: TurnSource[]): TurnSource | null {
  if (list.length === 0) return null;
  return list.find((s) => s !== 'user') ?? 'user';
}

export interface TurnSourceFacts {
  /** True when the thread was started by a host's automation run: every turn of it is `automation`. */
  isAutomation(terminalId: string): boolean;
}

export class TurnSources {
  private queues = new Map<string, TurnSource[]>();
  private open = new Set<string>();

  constructor(private readonly facts: TurnSourceFacts = { isAutomation: () => false }) {}

  /** A send that can start a turn (a message, a submitted line). */
  mark(terminalId: string, source: TurnSource): void {
    const q = this.queues.get(terminalId) ?? [];
    q.push(source);
    // A thread that never settles (a stuck turn) must not grow without end: fold the oldest entries into one.
    if (q.length > QUEUE_CAP) q.splice(0, q.length - QUEUE_CAP + 1, leastTrusted(q.slice(0, q.length - QUEUE_CAP + 1))!);
    this.queues.set(terminalId, q);
  }

  /** A committed status. A turn settles when the thread leaves `working` for idle, done or error. */
  onStatus(terminalId: string, status: string): void {
    if (status === 'working') { this.open.add(terminalId); return; }
    if (status === 'needs_input' || status === 'starting' || status === 'queued' || status === 'scheduled') return;
    if (!this.open.delete(terminalId)) return;
    const q = this.queues.get(terminalId);
    if (q && q.length) q.shift();
    if (q && q.length === 0) this.queues.delete(terminalId);
  }

  /** The process ended: nothing it queued will run. */
  onExit(terminalId: string): void {
    this.queues.delete(terminalId);
    this.open.delete(terminalId);
  }

  /** The source of the turn the thread runs now. */
  get(terminalId: string): TurnSource {
    const now = leastTrusted(this.queues.get(terminalId) ?? []) ?? 'system';
    if (this.facts.isAutomation(terminalId) && (now === 'user' || now === 'system')) return 'automation';
    return now;
  }
}

/**
 * The source of a POST /api/terminals/:id/message, from the request's principal (never from the body
 * alone): the owner's credential with `source: "user"` is the person; a thread key is that thread.
 */
export function turnSourceOfMessage(
  principal: { kind: string; terminalId?: string } | null,
  bodySource: unknown,
): TurnSource {
  if (!principal) return 'system';
  if (principal.kind === 'owner' || principal.kind === 'none') {
    if (bodySource === 'user') return 'user';
    if (bodySource === 'viewer') return 'viewer';
    return 'system';
  }
  if (principal.kind === 'thread' && principal.terminalId) return `thread:${principal.terminalId}`;
  if (principal.kind === 'chat') return 'chat';
  return 'system';
}
