import { useMemo } from 'react';
import type { ConvItem } from '../api/types';
import type { ChatBodySource } from '../components/tabs/chat/ChatBody';
import { timelineOf, type ViewItem } from './items';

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
function people(items: ViewItem[], senders: Senders): { named: ConvItem[]; colors: Map<string, string> } {
  const colors = new Map<string, string>();
  const named = items.map((it) => {
    if (it.kind !== 'user') return it;
    const from = senders.get(it.viewerName ?? null) ?? null;
    const { viewerName: _v, ...rest } = it;
    const next: ConvItem = from ? { ...rest, source: 'viewer', viewerName: from.name } : { ...rest, source: 'user' };
    if (from && !colors.has(from.name)) colors.set(from.name, from.color);
    return next;
  });
  return { named, colors };
}

export interface ShareChatSource {
  source: ChatBodySource;
  /** The colour of each sender by name (ViewerColors). */
  colors: Map<string, string>;
}

function withStreaming(named: ConvItem[], streaming: ConvItem[] | undefined): ConvItem[] {
  return streaming?.length ? [...named, ...streaming] : named;
}

function sourceOf(input: ShareChatInput, items: ConvItem[]): ChatBodySource {
  return { items, busy: input.busy, compacting: false, apiRetry: null, connected: input.connected };
}

/** The pure form (tests; the hook below memoizes each step). */
export function shareChatSource(input: ShareChatInput, senderOf: SenderOf): ShareChatSource {
  const folded = timelineOf(input.items).items;
  const { named, colors } = people(folded, sendersOf(folded, senderOf).senders);
  return { source: sourceOf(input, withStreaming(named, input.streaming)), colors };
}

/** The viewer's ChatBodySource. The items array stays the same while the transcript and the senders do. */
export function useShareChatSource(input: ShareChatInput, senderOf: SenderOf): ShareChatSource {
  const folded = useMemo(() => timelineOf(input.items).items, [input.items]);
  const { senders, key } = sendersOf(folded, senderOf);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `key` stands for `senders` (same answers, same items)
  const { named, colors } = useMemo(() => people(folded, senders), [folded, key]);
  const items = useMemo(() => withStreaming(named, input.streaming), [named, input.streaming]);
  const source = useMemo(() => sourceOf(input, items), [items, input.busy, input.connected]); // eslint-disable-line react-hooks/exhaustive-deps
  return { source, colors };
}
