/**
 * The rule an autonomous structured session applies to a tool request that needs permission: the ONE
 * source for what runs without asking.
 *
 * The Claude manager applies it to every `can_use_tool` request (manager.ts) before the thread's own
 * policy: a broad kill (broad-kill-guard.ts) is denied, everything else may run. A question
 * (AskUserQuestion) never reaches it: it always goes to a person.
 *
 * A thread in Claude Code's auto mode (2026-12-28) sends few requests: the classifier decides the rest in
 * the CLI. There the PreToolUse policy hook asks the daemon for this rule (IStructuredManager.policyVerdict),
 * and Chat, which has no hooks, has `ask` rules for a kill by name (endless/claude-args.ts).
 *
 * Chat user turns run on it on both harnesses. On Claude, auto mode decides first; what still arrives is
 * refused by this rule or goes to the person on a card. On Codex, the Chat user turn gets this rule as its
 * tool policy (endless/codex-turn.ts), unchanged: the Codex manager declines what it denies and approves the
 * rest. A test drives both real managers with the same requests (chat-permission-parity.test.ts).
 */
import { broadKillDenial } from '../broad-kill-guard.js';

export type ToolVerdict = { allow: true } | { allow: false; message: string };

/** The verdict for one request of an autonomous session. Tool names are Claude's (a Codex request is adapted first). */
export function autonomousRule(toolName: string, input: unknown): ToolVerdict {
  return broadKillDenial(toolName, input) ?? { allow: true };
}
