/**
 * Voice (4.18.0, "Talk to a thread"): THE target of a voice session. One interface.
 *
 * Talk has one engine (session.ts, gate.ts, policy.ts, narrator.ts, the prompt, the tools, the
 * providers). Only the target changes: what context it gives, where the owner's words go, how it
 * reports progress. Chat (targets/chat.ts) and a thread, Pretty or CLI (targets/thread.ts), each
 * implement this. The engine reads `caps`, never a transport or a harness.
 *
 * A target gives RAW texts. The engine scrubs every text before the voice model gets it
 * (speakable.ts). A target never decides whether the owner's yes is needed: policy.ts does.
 */

/** A line of the talk, or one voice tool call and its result (output already cut and redacted). */
export type VoiceRecord =
  | { type: 'owner' | 'voice'; text: string }
  | { type: 'tool'; id: string; name: string; input: unknown; output: string; ok: boolean };

export type TargetKind = 'chat' | 'thread';

export interface TargetCaps {
  /** How the owner's words reach the target. 'none': the session has no send tool. */
  send: 'turn' | 'steer' | 'queue' | 'typed' | 'none';
  /** The target can end its turn on its own (the thread stays). */
  interrupt: boolean;
  /** Question cards: answered with any words, with an option only, or not at all (the card is on a screen only). */
  questions: 'full' | 'options' | 'none';
  /** Allow or deny cards of a held tool call. */
  approvals: boolean;
  /** The target reports tool starts and ends (progress milestones). */
  toolEvents: boolean;
  /** A read-only question for the target's own model (Chat's look_up). */
  ask: boolean;
  /** A search in the target's own memory (Chat's search_memory). */
  search: boolean;
}

export const NO_CAPS: TargetCaps = { send: 'none', interrupt: false, questions: 'none', approvals: false, toolEvents: false, ask: false, search: false };

export interface TargetInfo {
  /** The name the voice says. Raw. */
  label: string;
  project: string;
  /** working | needs_input | idle | done | error | ... */
  status: string;
  activity: string | null;
  /** What the target works on. Raw. */
  task: string;
  /** claude, codex, grok, opencode, antigravity, chat. */
  harness: string;
}

/** A card the target waits on. Neutral: no import of a manager type. */
export type TargetCard =
  | { kind: 'question'; id: string; questions: { question: string; header?: string; multiSelect: boolean; options: { label: string; description?: string }[] }[] }
  | { kind: 'approval'; id: string; tool: string; /** What the tool does, raw: the engine scrubs it. */ summary: string };

export type CardAnswer =
  | { kind: 'question'; answers: Record<string, string> }
  | { kind: 'approval'; allow: boolean };

/** A tool class: the same for every harness (narrator.ts maps a tool name to it). */
export type ToolClass = 'run' | 'edit' | 'read' | 'test' | 'ask' | 'other';

export type TargetEvent =
  /** A turn edge. `text`: the agent's text of the turn (raw). `summary`: report_status. `error`: why it failed. `ownerSent`: the turn takes a message that the voice sent. */
  | { type: 'turn'; edge: 'start' | 'end'; outcome?: 'idle' | 'needs_help' | 'failed'; summary?: string; text?: string; error?: string }
  | { type: 'tool'; phase: 'start' | 'end'; cls: ToolClass; ok?: boolean; tests?: { passed: number; failed: number } }
  | { type: 'card'; card: TargetCard | null }
  | { type: 'status'; status: string; activity: string | null }
  | { type: 'gone' };

/** One item of the target's recent activity. Raw. */
export interface TargetItem { kind: 'owner' | 'agent' | 'tool' | 'result'; text?: string; cls?: ToolClass; ok?: boolean }

export interface SendMeta { via: 'voice'; callId: string; kind: 'words' | 'brief' }

export interface VoiceTarget {
  readonly kind: TargetKind;
  /** 'chat', or the terminal id. */
  readonly id: string;
  readonly caps: TargetCaps;
  info(): TargetInfo | null;
  /** The context block of the session start. Built with the engine's scrubbing renderers (context.ts). */
  context(): string;
  /** What the status tool gives the voice model: already scrubbed by the engine's renderers. */
  status(): Record<string, unknown>;
  activity(limit?: number): TargetItem[];
  pending(): TargetCard | null;
  subscribe(listener: (e: TargetEvent) => void): () => void;
  /** Deliver text. It passed the policy. 'deferred': it waits behind a turn of the target. */
  send(text: string, meta: SendMeta): 'started' | 'joined' | 'deferred' | 'queued';
  answer(cardId: string, a: CardAnswer): boolean;
  /** End the target's turn. The thread stays. */
  interrupt(): boolean;
  /** A line of the talk or a voice tool call, into the target's own log. Starts no turn. */
  record(e: VoiceRecord): void;
  ask?(question: string): Promise<string>;
  search?(query: string): { kind: string; text: string; at: number }[];
}
