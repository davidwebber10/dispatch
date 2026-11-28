/**
 * The rule an autonomous structured session applies to a tool request that needs permission: the ONE
 * source for what runs without asking.
 *
 * The Claude manager applies it to every `can_use_tool` request (manager.ts) before the thread's own
 * policy: a broad kill (broad-kill-guard.ts) is denied, everything else may run. A question
 * (AskUserQuestion) never reaches it: it always goes to a person.
 *
 * Chat user turns (owner, 2026-11-28: "Just make it same as Claude") run on it on BOTH harnesses. On
 * Claude, the Chat session is autonomous (no escalate), so the manager allows what this rule allows.
 * On Codex, the Chat user turn gets this rule as its tool policy (endless/codex-turn.ts): the Codex
 * manager declines what it denies and approves the rest; Codex's own question (requestUserInput)
 * goes to the person path, and Chat declines it, as it declines AskUserQuestion. A test drives both
 * real managers with the same requests and compares the answers (chat-permission-parity.test.ts).
 */
import { broadKillDenial } from '../broad-kill-guard.js';

export type ToolVerdict = { allow: true } | { allow: false; message: string };

/** The verdict for one request of an autonomous session. Tool names are Claude's (a Codex request is adapted first). */
export function autonomousRule(toolName: string, input: unknown): ToolVerdict {
  return broadKillDenial(toolName, input) ?? { allow: true };
}
