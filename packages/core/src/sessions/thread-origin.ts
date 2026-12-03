// packages/core/src/sessions/thread-origin.ts
// Who started a thread from outside the box (docs/headless-api.md, "Thread origin").
//
// A host that shows the box's chats inside its own product starts a thread with a top-level `origin`
// in the create body of POST /api/sessions/:id/terminals:
//
//   { "type": "claude-code", "config": { … }, "origin": { "kind": "host", "hostName": "Acme Hub", "assistantName": "Ask" } }
//
// The daemon keeps it in its own column (`terminals.origin`), never in `config`: `config.origin` is
// already the Chat marker ('endless'), and a thread cannot change its own origin through a config patch.
//
// What a host origin changes (nothing else):
//   - the thread's system prompt starts with who the agent is and what the person sees
//     (hostIdentityPrompt): two sentences of fact, no rules;
//   - the rest of the text the daemon injects into that thread names no product of its own
//     (presentAsHost): the person never sees this box's name, so the agent must not say it.
// A thread made in this box's own client has no origin and runs exactly as before.
//
// `origin` is a union on `kind` so that other origins (for example a host's automation run) fit the
// same field, column and parser.

export interface HostOrigin {
  kind: 'host';
  /** The product the person uses, e.g. "Acme Hub". */
  hostName: string;
  /** What the person calls the assistant, e.g. "Ask". */
  assistantName: string;
}

export type ThreadOrigin = HostOrigin;

/** A host or assistant name: 1 to 64 characters, letters and digits first, one line, no markup. */
export const ORIGIN_NAME = /^[\p{L}\p{N}][\p{L}\p{N} .&'()_-]{0,63}$/u;

export type OriginCheck = { ok: true; origin: ThreadOrigin | null } | { ok: false; error: string };

const HOST_ERROR = 'origin must be { kind: "host", hostName, assistantName } (names: 1 to 64 letters, digits, spaces or . & \' ( ) _ -)';

/**
 * The `origin` of a create body. `undefined` (absent): a normal thread. Anything else must be exactly
 * one of the known shapes, with no other key.
 */
export function parseThreadOrigin(value: unknown): OriginCheck {
  if (value === undefined) return { ok: true, origin: null };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false, error: HOST_ERROR };
  const o = value as Record<string, unknown>;
  if (o.kind === 'host') {
    const keys = Object.keys(o).sort();
    if (keys.length !== 3 || keys[0] !== 'assistantName' || keys[1] !== 'hostName' || keys[2] !== 'kind') return { ok: false, error: HOST_ERROR };
    if (typeof o.hostName !== 'string' || !ORIGIN_NAME.test(o.hostName)) return { ok: false, error: HOST_ERROR };
    if (typeof o.assistantName !== 'string' || !ORIGIN_NAME.test(o.assistantName)) return { ok: false, error: HOST_ERROR };
    return { ok: true, origin: { kind: 'host', hostName: o.hostName, assistantName: o.assistantName } };
  }
  return { ok: false, error: HOST_ERROR };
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

/** The host identity of a thread row, or null for a thread made on the box. */
export function hostIdentityOf(raw: string | null | undefined): HostOrigin | null {
  const origin = originOfColumn(raw);
  return origin?.kind === 'host' ? origin : null;
}

/**
 * The first lines of a host thread's system prompt: facts the model cannot know (who it is, what the
 * person sees). No rules. It names only the host's words.
 */
export function hostIdentityPrompt(host: HostOrigin): string {
  const { hostName, assistantName } = host;
  return `You are ${assistantName}, the assistant in ${hostName}. The person sees this thread, their workspace and their ` +
    `Inbox in ${hostName}, not the software or machine that runs you.`;
}

/**
 * Text the daemon injects into a host thread, with no product name of this box: "Dispatch" becomes
 * "the workspace". Paths, server and tool names are lower case and stay as they are. A thread with no
 * host identity gets the text unchanged.
 */
export function presentAsHost<T extends string | null | undefined>(host: HostOrigin | null, text: T): T {
  if (!host || !text) return text;
  return text
    .replace(/\b(?:the|a|an|this|your) Dispatch\b/g, (m) => (m[0] === m[0].toUpperCase() ? 'The workspace' : 'the workspace'))
    .replace(/(^|[.!?:]\s+|\n\s*(?:[-*#]+\s*)?)Dispatch\b/g, '$1The workspace')
    .replace(/\bDispatch\b/g, 'the workspace') as T;
}
