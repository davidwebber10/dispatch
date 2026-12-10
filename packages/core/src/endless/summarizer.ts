/**
 * The compaction model behind one interface, so the compactor runs against a fake in tests
 * and the engine can move to OpenRouter (summarizer-choice.ts) without touching the queues.
 */
export interface SummarizerSession {
  /** Send one user message in this conversation; resolve with the reply text. */
  ask(text: string): Promise<string>;
  close(): void;
}
export interface SummarizerOpenOptions {
  systemPrompt: string;
  /** Called once, when the first response begins to stream (the cache-write gate). */
  onFirstToken: () => void;
}
export interface Summarizer { open(opts: SummarizerOpenOptions): SummarizerSession }

export interface Usage {
  input: number; cacheRead: number; cacheWrite: number; output: number;
  /** The harness that ran the turn (absent on a compaction: those always run on Claude). */
  harness?: 'claude' | 'codex';
  /** The model the harness reported, when it reported one. */
  model?: string;
}

/**
 * What the usage ledger needs beside a Usage (analytics/surfaces.ts). It is a second argument of
 * `onUsage`, so the Usage objects of the in-memory lists are the same as before.
 */
export interface UsageMeta {
  /** A stable id of the result (its uuid), so one result is written one time. */
  id?: string;
  /** The model the harness named in its reply (a full id, never a tier alias). */
  model?: string;
  /** The time from the start of the work to its result. */
  durationMs?: number;
  /** The figure leaves usage out (a Claude result leaves the usage of subagents out). */
  partial?: boolean;
  /** true = fast mode, false = standard speed; absent = not known. */
  fast?: boolean;
  /** The work ended in an error. */
  error?: boolean;
  /** Chat only: the purpose of the message that started the turn (`memory`: a memory question). */
  purpose?: 'memory';
}

export function usageOf(raw: unknown): Usage | null {
  if (!raw || typeof raw !== 'object') return null;
  const u = raw as Record<string, unknown>;
  const n = (v: unknown) => (typeof v === 'number' ? v : 0);
  return { input: n(u.input_tokens), cacheRead: n(u.cache_read_input_tokens), cacheWrite: n(u.cache_creation_input_tokens), output: n(u.output_tokens) };
}
