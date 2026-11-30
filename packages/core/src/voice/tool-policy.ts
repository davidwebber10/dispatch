/**
 * Voice tools (4.17.0): which MCP tool may the voice call by itself, with no spoken yes?
 *
 * Only a tool that reads. The rule, in order (owner decision 2026-11-30: "use the readOnlyHint where
 * present, else a conservative allowlist by name; when unsure, treat it as a write"):
 *
 *  1. Never: a server that holds secrets or acts for the owner (Doppler, the Inbox, the Dispatch
 *     thread server), and every tool that is not an MCP tool.
 *  2. The memory server: its read tools only (the same list as the Chat lookup).
 *  3. A `destructive` hint: a write.
 *  4. A `readOnly` hint: a read, unless the name has a write verb. Hint and name that disagree are a
 *     doubt, and a doubt is a write.
 *  5. No hint: the name decides (endless/lookup.ts `isReadTool`): the first verb must be a read verb,
 *     and no word may be a write verb. A name with no verb is a write.
 *
 * A write is never lost: the voice says that it needs Chat, and the owner can start it with a yes.
 */
import { isReadTool, hasWriteWord } from '../endless/lookup.js';

/** The CLI reports a hint only when it is true (mcp_status: `readOnly`, `destructive`). */
export interface PolicyTool { name: string; hints?: { readOnly?: boolean; destructive?: boolean } }

/** Servers the voice never calls, in lower case. The Inbox is reached by the voice's own send_to_user tool. */
const NEVER = new Set(['doppler', 'plugin-previews', 'dispatch']);

export function voiceMayCall(tool: PolicyTool): boolean {
  const parts = String(tool?.name ?? '').split('__');
  if (parts[0] !== 'mcp' || parts.length < 3 || !parts[1] || !parts.slice(2).join('__')) return false;
  const server = parts[1];
  if (NEVER.has(server.toLowerCase())) return false;
  if (server === 'memory') return isReadTool(tool.name);
  const hints = tool.hints ?? {};
  if (hints.destructive) return false;
  if (hints.readOnly) return !hasWriteWord(parts.slice(2).join('__'));
  return isReadTool(tool.name);
}
