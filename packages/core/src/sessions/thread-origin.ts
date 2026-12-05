// packages/core/src/sessions/thread-origin.ts
// Who started a thread from outside the box (docs/headless-api.md section 13, "Thread origin").
//
// A host names it in a top-level `origin` field of POST /api/sessions/:id/terminals. One field, one
// column (`terminals.origin`, never `config`: `config.origin` is already the Chat marker 'endless'),
// two kinds:
//
//   { "kind": "host", "hostName": "Acme Hub", "assistantName": "Ask" }
//       A host shows the box's chats inside its own product, as its own assistant.
//   { "kind": "automation", "id": "<automation>", "runId": "<run>" [, "hostName": "…", "assistantName": "…"] }
//       A host's automation run. The two names are optional, and come together or not at all: with
//       them the run also presents as the host's assistant.
//
// What a host identity changes (kind "host", or "automation" with the names):
//   - the system prompt starts with two sentences of fact (hostIdentityPrompt): who the agent is and
//     what the person sees. No rules;
//   - the rest of the injected text names no product of this box (presentAsHost).
// What an automation origin changes:
//   - the thread shows a small "Automation" label in the web client;
//   - nobody watches the run, so the daemon answers the agent's question card itself (UNATTENDED_ANSWER),
//     and refuses at once any other request that would wait for a person (a gated tool, an MCP approval
//     form), with UNATTENDED_REFUSAL and an `automation_refused` notice the host reads from the journal;
//   - a working automation thread counts as activity for the host's idle sleep (os/idle-info.ts).
//   It is NOT a box automation: `automations.enabled` counts only the work the box starts by itself.
// A thread made in this box's own client has no origin and runs exactly as before.

/** What the person calls the product and the assistant. */
export interface HostIdentity {
  /** The product the person uses, e.g. "Acme Hub". */
  hostName: string;
  /** What the person calls the assistant, e.g. "Ask". */
  assistantName: string;
}

export interface HostOrigin extends HostIdentity {
  kind: 'host';
}

export interface AutomationOrigin extends Partial<HostIdentity> {
  kind: 'automation';
  id: string;
  runId: string;
}

export type ThreadOrigin = HostOrigin | AutomationOrigin;

/** An automation id or run id: short, and safe in a log line, a URL or a file name. */
export const ORIGIN_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** A host or assistant name: 1 to 64 characters, letters and digits first, one line, no markup. */
export const ORIGIN_NAME = /^[\p{L}\p{N}][\p{L}\p{N} .&'()_-]{0,63}$/u;

/** What the daemon answers, at once, to a question card in an automation thread. */
export const UNATTENDED_ANSWER = "This is a scheduled run; nobody is watching, so questions can't be answered live.";

/**
 * What the daemon answers, at once, to a gated tool in an automation thread: nobody can approve it, so
 * it is refused instead of waiting until the host stops the run. The model reads it as the tool's
 * result and goes on with what it can do.
 */
export const UNATTENDED_REFUSAL =
  "This is a scheduled run; nobody is watching, so this action can't be approved live and was refused. " +
  'Do what you can without it, and say in your answer what you could not do.';

export type OriginCheck = { ok: true; origin: ThreadOrigin | null } | { ok: false; error: string };

const ORIGIN_ERROR =
  'origin must be { kind: "host", hostName, assistantName } or { kind: "automation", id, runId } with, optionally, ' +
  'both hostName and assistantName (ids: 1 to 128 of A-Z a-z 0-9 _ -; names: 1 to 64 letters, digits, spaces or . & \' ( ) _ -)';

const sameKeys = (o: Record<string, unknown>, keys: string[]): boolean => {
  const have = Object.keys(o).sort();
  const want = [...keys].sort();
  return have.length === want.length && have.every((k, i) => k === want[i]);
};
const isName = (v: unknown): v is string => typeof v === 'string' && ORIGIN_NAME.test(v);
const isId = (v: unknown): v is string => typeof v === 'string' && ORIGIN_ID.test(v);

/**
 * The `origin` of a create body. `undefined` (absent): a normal thread. Anything else must be exactly
 * one of the shapes above, with no other key.
 */
export function parseThreadOrigin(value: unknown): OriginCheck {
  if (value === undefined) return { ok: true, origin: null };
  const bad = { ok: false as const, error: ORIGIN_ERROR };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return bad;
  const o = value as Record<string, unknown>;
  if (o.kind === 'host') {
    if (!sameKeys(o, ['kind', 'hostName', 'assistantName']) || !isName(o.hostName) || !isName(o.assistantName)) return bad;
    return { ok: true, origin: { kind: 'host', hostName: o.hostName, assistantName: o.assistantName } };
  }
  if (o.kind === 'automation') {
    if (!isId(o.id) || !isId(o.runId)) return bad;
    if (sameKeys(o, ['kind', 'id', 'runId'])) return { ok: true, origin: { kind: 'automation', id: o.id, runId: o.runId } };
    if (!sameKeys(o, ['kind', 'id', 'runId', 'hostName', 'assistantName']) || !isName(o.hostName) || !isName(o.assistantName)) return bad;
    return { ok: true, origin: { kind: 'automation', id: o.id, runId: o.runId, hostName: o.hostName, assistantName: o.assistantName } };
  }
  return bad;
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

/** The host identity of a thread row (a host thread, or an automation run that names one), or null. */
export function hostIdentityOf(raw: string | null | undefined): HostIdentity | null {
  const origin = originOfColumn(raw);
  if (!origin?.hostName || !origin.assistantName) return null;
  return { hostName: origin.hostName, assistantName: origin.assistantName };
}

/**
 * The first lines of a host thread's system prompt: facts the model cannot know (who it is, what the
 * person sees). No rules. It names only the host's words.
 */
export function hostIdentityPrompt(host: HostIdentity): string {
  const { hostName, assistantName } = host;
  return `You are ${assistantName}, the assistant in ${hostName}. The person sees this thread and their ` +
    `Inbox in ${hostName}, not the software or machine that runs you.`;
}

/**
 * Text the daemon injects into a host thread, with no product name of this box: "Dispatch" becomes
 * the assistant's name (for OS, "Ask"). Not "the workspace": the host names one folder panel
 * Workspace (the thread's workspace/ folder), so the word must not also mean the whole machine.
 * Paths, server and tool names are lower case and stay as they are. A thread with no host identity
 * gets the text unchanged.
 */
export function presentAsHost<T extends string | null | undefined>(host: HostIdentity | null, text: T): T {
  if (!host || !text) return text;
  return text.replace(/\bDispatch\b/g, host.assistantName) as T;
}
