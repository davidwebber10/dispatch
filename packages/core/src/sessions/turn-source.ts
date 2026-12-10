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
//   user-unbound  the same, in a thread whose key is NOT bound to that thread alone (a harness with
//                 `keyBound: false`, today Codex: its Pretty threads share one app-server process, and
//                 its CLI view reads the key from a file every workload can read). Another thread of
//                 the box could act as this one, so the host must not treat it as the person
//   thread:<id>   a message from another thread's key (message_thread, message_agent, spawn_agent)
//   chat          a message from Chat's key
//   viewer        a message from a person a thread is shared with (not the owner)
//   mcp           the owner's credential with `source: "mcp"`: the host relays a message that an MCP
//                 client sent in the person's name (another assistant, a script). The person did not
//                 type it in this thread, so the host must ask before any write of that turn
//   automation    any turn of a thread that a host's automation run started (origin kind automation)
//   system        everything else: the daemon's own sends (notices, watches, recaps, resumes, a
//                 queued task, an answer it gives for an automation), a turn the harness began by
//                 itself (a finished subagent, a background task), and any thread the daemon has no
//                 record for (for example after a restart)
//
// The header comes from the daemon's own record, never from the caller: a thread key cannot set it,
// and `source: "user"` in a body counts only with the owner's credential.
//
// How a turn is followed. A send that can start a turn records its source as PENDING. When the thread
// starts a turn (its status becomes `working`), the turn takes every pending entry and is the least
// trusted of them (`user` only when every one is `user`); with none pending, the turn is `system` (the
// harness started it by itself). A send while a turn is open joins that turn (it can only lower it)
// and is also kept pending for the next turn, EXCEPT a `user` send: a person's message that the harness
// folds into the open turn must not make a later turn that nobody marked count as theirs. When it runs
// as a turn of its own instead, that turn counts as `system` (the host asks again). A pending entry
// that no turn took within PENDING_TTL_MS is dropped. The rules can make a turn count as LESS trusted
// than who really started it, never as more: a turn is `user` only when it started within a minute of
// the person's own send, with every entry it took the person's.
//
// === AGENT NOTES ===
// - A new way to put input into a thread must call `TurnSources.mark` (through SessionService) with
//   its own source. A send that does not mark leaves the queue alone; the turn it starts then counts
//   as `system` only when the queue is empty, so an unmarked send can ride a person's open turn. Keep
//   every daemon send on ThreadMessages, which marks `system` by default.
// - Never derive `user` from anything a key principal sent.

export type TurnSource = 'user' | 'user-unbound' | `thread:${string}` | 'chat' | 'viewer' | 'mcp' | 'automation' | 'system';

export const TURN_SOURCE_HEADER = 'x-dispatch-turn-source';

const QUEUE_CAP = 32;
/**
 * A pending entry counts only for a turn that starts within this time. A turn starts within a second of
 * its send; an entry no turn took (input the harness ignored, an Enter on an empty CLI prompt) must
 * not make a much later turn that the harness started by itself count as the person's.
 */
export const PENDING_TTL_MS = 60_000;

/** The least trusted of a list: `user` only when every entry is `user`. */
function leastTrusted(list: TurnSource[]): TurnSource | null {
  if (list.length === 0) return null;
  return list.find((s) => s !== 'user') ?? 'user';
}

export interface TurnSourceFacts {
  /** True when the thread was started by a host's automation run: every turn of it is `automation`. */
  isAutomation(terminalId: string): boolean;
  /**
   * False when the thread's key is not bound to that thread alone (providers: `keyBound: false`): its
   * `user` turns go out as `user-unbound`. Absent: bound.
   */
  isKeyBound?(terminalId: string): boolean;
}

export class TurnSources {
  /** Sources recorded while no turn was open (with the time), for the next turn to take. */
  private pending = new Map<string, Array<{ source: TurnSource; at: number }>>();
  /** The source of the open turn, for a thread whose status is `working`. */
  private current = new Map<string, TurnSource>();

  private readonly facts: TurnSourceFacts;
  private readonly now: () => number;

  constructor(facts: TurnSourceFacts = { isAutomation: () => false }, now: () => number = Date.now) {
    this.facts = facts;
    this.now = now;
  }

  /** The pending entries still young enough to be the start of the next turn. */
  private fresh(terminalId: string): TurnSource[] {
    const t = this.now();
    const q = (this.pending.get(terminalId) ?? []).filter((e) => t - e.at <= PENDING_TTL_MS);
    if (q.length) this.pending.set(terminalId, q); else this.pending.delete(terminalId);
    return q.map((e) => e.source);
  }

  /** A send that can start a turn (a message, a submitted line). */
  mark(terminalId: string, source: TurnSource): void {
    const open = this.current.get(terminalId);
    if (open !== undefined) {
      // It joins the open turn (never raises it) ...
      this.current.set(terminalId, leastTrusted([open, source])!);
      // ... and, unless it is the person's, it may also be the next turn: keep it pending.
      if (source === 'user') return;
    }
    const q = this.pending.get(terminalId) ?? [];
    q.push({ source, at: this.now() });
    // A thread that never starts a turn must not grow without end: fold the oldest entries into one.
    if (q.length > QUEUE_CAP) {
      const old = q.splice(0, q.length - QUEUE_CAP + 1);
      q.unshift({ source: leastTrusted(old.map((e) => e.source))!, at: Math.min(...old.map((e) => e.at)) });
    }
    this.pending.set(terminalId, q);
  }

  /**
   * A committed status. `working` starts a turn (when none is open): it takes every pending entry, or is
   * `system` with none. Idle, done or error end it. A question or an approval mid-turn changes nothing.
   */
  onStatus(terminalId: string, status: string): void {
    if (status === 'working') {
      if (this.current.has(terminalId)) return;
      const q = this.fresh(terminalId);
      this.pending.delete(terminalId);
      this.current.set(terminalId, leastTrusted(q) ?? 'system');
      return;
    }
    if (status === 'needs_input' || status === 'starting' || status === 'queued' || status === 'scheduled') return;
    this.current.delete(terminalId);
  }

  /** The process ended: nothing it had pending will run. */
  onExit(terminalId: string): void {
    this.pending.delete(terminalId);
    this.current.delete(terminalId);
  }

  /**
   * The source of the turn the thread runs now. Before the status says `working` (the first frames of a
   * turn arrive a moment after the send), the turn that is starting is the one the pending entries start.
   */
  get(terminalId: string): TurnSource {
    const now = this.current.get(terminalId) ?? leastTrusted(this.fresh(terminalId)) ?? 'system';
    if (this.facts.isAutomation(terminalId) && (now === 'user' || now === 'system')) return 'automation';
    if (now === 'user' && this.facts.isKeyBound && !this.facts.isKeyBound(terminalId)) return 'user-unbound';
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
  separated = false,
): TurnSource {
  if (!principal) return 'system';
  // `none` is the owner's own page on a desktop install (loopback, no key). On a box with privilege
  // separation the box gate refuses every keyless request from inside the box before any route
  // (tests/privsep/keyless-workload-message.test.ts). Should one still arrive here, it is not the
  // person: on a separated box `none` is `system`.
  if (principal.kind === 'none' && separated) return 'system';
  if (principal.kind === 'owner' || principal.kind === 'none') {
    if (bodySource === 'user') return 'user';
    if (bodySource === 'viewer') return 'viewer';
    if (bodySource === 'mcp') return 'mcp';
    return 'system';
  }
  if (principal.kind === 'thread' && principal.terminalId) return `thread:${principal.terminalId}`;
  if (principal.kind === 'chat') return 'chat';
  return 'system';
}
