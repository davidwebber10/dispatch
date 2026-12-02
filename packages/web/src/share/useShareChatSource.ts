import { useMemo } from 'react';
import type { ConvItem, PermissionQuestion } from '../api/types';
import type { ChatBodyPaging, ChatBodySource } from '../components/tabs/chat/ChatBody';
import { authProseToHide, loginItemFor } from '../components/tabs/chat/authItems';
import { timelineOf, type ViewItem } from './items';
import type { ThreadState } from './state';

// The viewer's adapter for the one chat body (components/tabs/chat/ChatBody.tsx, owner 2026-12-02: "so
// there's just one source for it"). The owner's ChatView fills a ChatBodySource from useStructuredChat;
// this fills it from the share state: the journal window the room sends, folded with the owner's fold
// (items.ts timelineOf → lib/convFold.ts), and the human messages named by sender.

/**
 * Who wrote a human message: `viewerName` is set for a viewer's message, null for the owner's own.
 * Return null when the reader wrote it (the normal user bubble), else the sender's name and colour.
 */
export type SenderOf = (viewerName: string | null) => { name: string; color: string } | null;

export interface ShareChatInput {
  /** The journal window (share items, as the room sends them). */
  items: unknown[];
  busy: boolean;
  /** The socket to the room is open. */
  connected: boolean;
  /**
   * Items that still stream (the live-text seam): already ConvItems, drawn after the finished ones by the
   * owner's own leaves. The share/ live-text code makes them from the room's live frames.
   */
  streaming?: ConvItem[];
  /** The room's last state frame (null: none came, an older daemon or relay). */
  thread?: ThreadState | null;
  /** Older pages asked of the host (share/older.ts): the owner's paging. Absent: nothing older to ask for. */
  paging?: ChatBodyPaging;
}

type Senders = Map<string | null, ReturnType<SenderOf>>;

/** senderOf's answer for each sender in the items. ShareApp makes a new senderOf on every render (each
 *  pointer frame); the answers, not the function, decide when the items are named again. */
function sendersOf(items: ViewItem[], senderOf: SenderOf): { senders: Senders; key: string } {
  const senders: Senders = new Map();
  for (const it of items) {
    if (it.kind !== 'user') continue;
    const n = it.viewerName ?? null;
    if (!senders.has(n)) senders.set(n, senderOf(n));
  }
  return { senders, key: JSON.stringify([...senders]) };
}

/**
 * Human messages as the owner's UserBubble draws them: the reader's own message is the plain user bubble
 * (source 'user'); the owner's and other viewers' messages are a person's bubble (source 'viewer') under the
 * sender's name, in the colour the room gives them (ViewerColors).
 */
/** The named copy of each human message, kept while its row and its sender stay (stable React keys: items.ts). */
const namedCache = new WeakMap<ViewItem, { from: string; out: ConvItem }>();

function people(items: ViewItem[], senders: Senders): { named: ConvItem[]; colors: Map<string, string> } {
  const colors = new Map<string, string>();
  const named = items.map((it) => {
    if (it.kind !== 'user') return it;
    const from = senders.get(it.viewerName ?? null) ?? null;
    if (from && !colors.has(from.name)) colors.set(from.name, from.color);
    const fromKey = from ? from.name : '';
    const hit = namedCache.get(it);
    if (hit && hit.from === fromKey) return hit.out;
    const { viewerName: _v, ...rest } = it;
    const next: ConvItem = from ? { ...rest, source: 'viewer', viewerName: from.name } : { ...rest, source: 'user' };
    namedCache.set(it, { from: fromKey, out: next });
    return next;
  });
  return { named, colors };
}

export interface ShareChatSource {
  source: ChatBodySource;
  /** The colour of each sender by name (ViewerColors). */
  colors: Map<string, string>;
  /**
   * The question that waits for the owner, from the last AskUserQuestion call with no result: null when the
   * state says no question waits; [] when it says one waits but the call is not in the window.
   */
  question: PermissionQuestion[] | null;
  /** A turn runs (also while a question waits): the timeline's live step rows. */
  turnRunning: boolean;
  /** Signed out: the failed result the notice replaces, and the CLI's login-error prose to leave out. */
  loginItem: ConvItem | null;
  hidden: Set<ConvItem>;
}

const NO_HIDDEN = new Set<ConvItem>();

/** The questions of the last AskUserQuestion call that has no result yet. */
function waitingQuestion(items: ConvItem[]): PermissionQuestion[] {
  const answered = new Set<string>();
  for (const it of items) if (it.kind === 'tool-result' && it.toolId) answered.add(it.toolId);
  for (let k = items.length - 1; k >= 0; k--) {
    const it = items[k];
    if (it.kind !== 'tool' || it.toolName !== 'AskUserQuestion') continue;
    if (it.toolId && answered.has(it.toolId)) return [];
    try {
      const qs = JSON.parse(it.toolInput ?? '{}')?.questions;
      return Array.isArray(qs) ? qs.filter((q): q is PermissionQuestion => !!q && typeof q.question === 'string') : [];
    } catch { return []; }
  }
  return [];
}

/** The parts the thread state adds: the question, the sign-in items. */
function stateParts(items: ConvItem[], thread: ThreadState | null | undefined) {
  const question = thread?.question ? waitingQuestion(items) : null;
  const loginItem = thread?.signedOut ? loginItemFor(undefined, items, true) : null;
  const hidden = loginItem ? authProseToHide(items, loginItem) : NO_HIDDEN;
  return { question, loginItem, hidden };
}

function withStreaming(named: ConvItem[], streaming: ConvItem[] | undefined): ConvItem[] {
  return streaming?.length ? [...named, ...streaming] : named;
}

function sourceOf(input: ShareChatInput, items: ConvItem[], question: PermissionQuestion[] | null): ChatBodySource {
  const t = input.thread;
  return {
    items,
    // A question that waits takes the Working row's place, as on the owner's page (the turn still runs).
    busy: input.busy && !question,
    compacting: t?.compacting ?? false,
    apiRetry: t?.retry ? { attempt: t.retry.attempt, maxRetries: t.retry.max, ...(t.retry.status !== undefined ? { errorStatus: t.retry.status } : {}) } : null,
    connected: input.connected,
    ...(input.paging ? { paging: input.paging } : {}),
  };
}

/** The pure form (tests; the hook below memoizes each step). */
export function shareChatSource(input: ShareChatInput, senderOf: SenderOf): ShareChatSource {
  const folded = timelineOf(input.items).items;
  const { named, colors } = people(folded, sendersOf(folded, senderOf).senders);
  const items = withStreaming(named, input.streaming);
  const parts = stateParts(items, input.thread);
  return { source: sourceOf(input, items, parts.question), colors, turnRunning: input.busy, ...parts };
}

/** The viewer's ChatBodySource. The items array stays the same while the transcript and the senders do. */
export function useShareChatSource(input: ShareChatInput, senderOf: SenderOf): ShareChatSource {
  const folded = useMemo(() => timelineOf(input.items).items, [input.items]);
  const { senders, key } = sendersOf(folded, senderOf);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `key` stands for `senders` (same answers, same items)
  const { named, colors } = useMemo(() => people(folded, senders), [folded, key]);
  const items = useMemo(() => withStreaming(named, input.streaming), [named, input.streaming]);
  const parts = useMemo(() => stateParts(items, input.thread), [items, input.thread]);
  const source = useMemo(() => sourceOf(input, items, parts.question), [items, input.busy, input.connected, input.thread, input.paging, parts.question]); // eslint-disable-line react-hooks/exhaustive-deps
  return { source, colors, turnRunning: input.busy, ...parts };
}
