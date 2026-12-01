/**
 * Voice prompt (4.18.0): base (prompt/base.ts) + the card of the target (prompt/cards.ts) + the
 * context. One prompt for every target. This file keeps the 4.17.0 names, so callers did not change.
 *
 * The rules in a prompt are the SOFT layer. The hard rules are in code: which text can reach this
 * model at all (the targets), the scrub (speakable.ts), the confirm table (policy.ts), the gate
 * (gate.ts), the read-only lookup (endless/lookup.ts). Nothing here is relied on for safety.
 */
import type { VoiceTool } from './types.js';
import type { TargetCaps } from './target.js';
import { HUB_TOOLS, STARTERS } from './tools.js';
import { CHAT_CARD, CHAT_TOOLS, allowedTools, type VoiceCard } from './prompt/cards.js';

export { TOOL_STATUS, TOOL_THREAD, TOOL_SEARCH, TOOL_LOOKUP, TOOL_START, TOOL_STOP } from './prompt/cards.js';
export { stillCheckingMessage, lookupMessage, lookupFailedMessage } from './prompt/base.js';

/** The Chat card's talk tools (4.17.0 order). */
export const CORE_TOOLS: VoiceTool[] = CHAT_TOOLS.map((t) => t.def);

/** The common tools of every session: the read tools of the starting set and the hub (lookups, find_tool, send_to_user). */
export const COMMON_TOOLS: VoiceTool[] = [...STARTERS.map((st) => st.def), ...HUB_TOOLS];

/** Every tool of a Chat session (4.17.0): about 20 definitions. The ~370 MCP schemas stay out (find_tool). */
export const VOICE_TOOLS: VoiceTool[] = [...CORE_TOOLS, ...COMMON_TOOLS];

/** The tools of one session: the card's tools that the caps allow, then the common tools. */
export function sessionTools(card: VoiceCard, caps: TargetCaps): VoiceTool[] {
  return [...allowedTools(card, caps).map((t) => t.def), ...COMMON_TOOLS];
}

export interface PromptInput { context: string; card?: VoiceCard }

export function voiceInstructions(opts: PromptInput): string { return (opts.card ?? CHAT_CARD).instructions(opts.context); }
export function liveInstructions(opts: PromptInput): string { return (opts.card ?? CHAT_CARD).live(opts.context); }
export function backendInstructions(card: VoiceCard = CHAT_CARD): string { return card.backend(); }

/** The spoken channel: Chat's reply after a kickoff. `text` is already scrubbed. */
export function resultMessage(text: string): string { return CHAT_CARD.result(text); }
export function failureMessage(text: string): string { return CHAT_CARD.failure(text); }
