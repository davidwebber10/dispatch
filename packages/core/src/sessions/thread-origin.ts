// packages/core/src/sessions/thread-origin.ts
// Who started a thread from outside the box (docs/headless-api.md, "Thread origin").
//
// A host that owns automations starts an ordinary chat thread when one fires, and names the run in a
// top-level `origin` field of POST /api/sessions/:id/terminals:
//
//   { "type": "claude-code", "config": { … }, "origin": { "kind": "automation", "id": "<automation>", "runId": "<run>" } }
//
// The daemon keeps it in its own column (`terminals.origin`), never in `config`: `config.origin` is
// already the Chat marker ('endless'), and a thread cannot change its own origin through a config patch.
//
// What an automation origin changes (nothing else):
//   - the thread shows a small "Automation" label in the web client;
//   - nobody watches the run, so the daemon answers the agent's question card itself (UNATTENDED_ANSWER);
//   - a working automation thread counts as activity for the host's idle sleep (os/idle-info.ts).
// It is NOT a box automation: `automations.enabled` counts only the work the box starts by itself.

export interface ThreadOrigin {
  kind: 'automation';
  id: string;
  runId: string;
}

/** An automation id or run id: short, and safe in a log line, a URL or a file name. */
export const ORIGIN_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** What the daemon answers, at once, to a question card in an automation thread. */
export const UNATTENDED_ANSWER = "This is a scheduled run; nobody is watching, so questions can't be answered live.";

export type OriginCheck = { ok: true; origin: ThreadOrigin | null } | { ok: false; error: string };

/**
 * The `origin` of a create body. `undefined` (absent): a normal thread. Anything else must be exactly
 * `{ kind: 'automation', id, runId }` with both ids matching ORIGIN_ID, and no other key.
 */
export function parseThreadOrigin(value: unknown): OriginCheck {
  if (value === undefined) return { ok: true, origin: null };
  const bad = { ok: false as const, error: 'origin must be { kind: "automation", id, runId } (ids: 1 to 128 of A-Z a-z 0-9 _ -)' };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return bad;
  const o = value as Record<string, unknown>;
  const keys = Object.keys(o).sort();
  if (keys.length !== 3 || keys[0] !== 'id' || keys[1] !== 'kind' || keys[2] !== 'runId') return bad;
  if (o.kind !== 'automation') return bad;
  if (typeof o.id !== 'string' || !ORIGIN_ID.test(o.id)) return bad;
  if (typeof o.runId !== 'string' || !ORIGIN_ID.test(o.runId)) return bad;
  return { ok: true, origin: { kind: 'automation', id: o.id, runId: o.runId } };
}

/** The origin saved on a thread row (its JSON column). Anything unreadable reads as none. */
export function originOfColumn(raw: string | null | undefined): ThreadOrigin | null {
  if (!raw) return null;
  try {
    const parsed = parseThreadOrigin(JSON.parse(raw));
    return parsed.ok ? parsed.origin : null;
  } catch {
    return null;
  }
}

/** True when the row's origin is an automation run. */
export function isAutomationOrigin(raw: string | null | undefined): boolean {
  return originOfColumn(raw)?.kind === 'automation';
}
