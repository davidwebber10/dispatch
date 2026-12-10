import { useCallback, useMemo, type ReactNode } from 'react';
import type { ConvItem } from '../api/types';
import { renderMarkdown } from '../lib/markdown';
import { sanitize } from '../lib/sanitizeMarkdown';
import { DataImagesOnly, dropNonDataImages } from '../lib/imagePolicy';
import type { TimelineExtensions } from '../components/tabs/chat/timeline';
import { ChatBody, type ChatBodyPaging } from '../components/tabs/chat/ChatBody';
import { AskQuestionCard } from '../components/tabs/chat/AskQuestionCard';
import { SignedOutNotice } from './SignedOutNotice';
import type { ThreadState } from './state';
import { ImageViewerHost } from '../components/ChatImage';
import { ViewerColors } from './viewerColors';
import { ShareNameRows } from './ViewerBubble';
import { useShareChatSource, type SenderOf } from './useShareChatSource';
import { useRevealedLive } from './useRevealedLive';

export type { SenderOf } from './useShareChatSource';

// The viewer's Pretty transcript is the OWNER'S OWN chat body (one renderer, owner 2026-12-02: "why aren't
// we just using dispatch pretty view again? so there's just one source for it?"): ChatBody, the body
// ChatView draws, fed by the viewer's adapter (useShareChatSource). Read-only here:
//   - no `onViewFile` (no "View file"), no login card, no report-status dismiss store of the owner;
//   - the owner's store modules are swapped for src/share/viewerShims in the share build, so the
//     page holds no daemon client (scripts/check-share-bundle.mjs);
//   - images: data: URLs only (lib/imagePolicy.ts DataImagesOnly), never a remote or a relay request.

const READER_WROTE_ALL: SenderOf = () => null;

/**
 * Sanitized Markdown (the app's chokepoint, lib/sanitizeMarkdown.ts), then every <img> whose source is
 * not a data: image is replaced by its alt text, on inert markup: a remote image is never requested.
 * The transcript itself renders through the owner's <Markdown> under DataImagesOnly, the same rule.
 */
export function safeMarkdownHtml(text: string, missing?: (lang: string) => void): string {
  return dropNonDataImages(sanitize(renderMarkdown(text, missing)));
}

const VIEWPORT = { className: 'share-scroll', 'aria-label': 'Shared thread' };

export interface PrettyViewProps {
  items: unknown[];
  busy: boolean;
  /** The socket to the room is open (an empty transcript reads "Reconnecting…" until then). Default: open. */
  connected?: boolean;
  /** Streaming items (liveItems.ts): drawn after the journal items, as the owner's chat draws a block in progress. */
  live?: ConvItem[];
  /** The room's last state frame: compaction, API retry, sign-in, a waiting question. Null: none came. */
  thread?: ThreadState | null;
  /** Who answers a question and signs in (the notices name them). */
  ownerName?: string;
  /** Called with the scrolling element (the presence container). */
  onContainer?: (el: HTMLDivElement | null) => void;
  /** Drawn inside the scrolling element, after the items (the presence layer). */
  overlay?: ReactNode;
  /** Who wrote each human message (default: the reader wrote them all). */
  senderOf?: SenderOf;
  /** The reader's colour, for the "You" name row above their own messages. */
  youColor?: string;
  /** The share's id: the body's scope (tool-calls view, open gate). */
  scopeId?: string;
  /** Older pages (share/older.ts): scroll to the top to load earlier messages, as on the owner's page. */
  paging?: ChatBodyPaging;
  /** The viewer follows the owner's scroll: the body's own stick-to-end is off (ChatBody `following`). */
  following?: boolean;
}

/** The read-only conversation. Each drawn unit is one `data-share-item` block (the presence anchor). */
const NO_ANSWER = () => false;

export function PrettyView({ items, busy, connected = true, live, thread = null, ownerName = 'The owner', onContainer, overlay, senderOf = READER_WROTE_ALL, youColor = 'var(--color-accent)', scopeId = 'share', paging, following = false }: PrettyViewProps) {
  // A name row on every human message, as the owner's chat draws while it shares (ViewerBubble.tsx).
  const nameRows = useMemo(() => ({ youColor }), [youColor]);
  // Live text at the owner's reveal pace (useRevealedLive.ts, the same pacing as the owner's chat).
  const streaming = useRevealedLive(live);
  const { source, colors, question, turnRunning, loginItem, hidden } = useShareChatSource({ items, busy, connected, streaming, thread, paging }, senderOf);
  const colorOf = useCallback((name: string) => colors.get(name), [colors]);
  // The presence anchors (`data-share-item`, the journal seq) come from renderTimeline itself
  // (shareItemAttr), the same anchors the owner's chat carries. Signed out: the read-only notice takes the
  // failed result's place, where the owner sees their SignedOutCard.
  const ext = useMemo<TimelineExtensions>(() => ({ turnRunning, ...(loginItem ? { authCard: <SignedOutNotice ownerName={ownerName} /> } : {}) }), [turnRunning, loginItem, ownerName]);
  // A question that waits: the owner's own card, read-only (the owner answers it).
  const questionCard = question ? (question.length
    ? <AskQuestionCard questions={question} onAnswer={NO_ANSWER} readOnly={`${ownerName} answers this question. The thread goes on after that.`} />
    : <span data-testid="ask-read-only">A question waits for {ownerName}.</span>) : undefined;

  return (
    <ShareNameRows.Provider value={nameRows}>
    <DataImagesOnly.Provider value>
    <ViewerColors.Provider value={colorOf}>
    <ImageViewerHost>
    <div className="chat-scope share-pretty">
      <ChatBody scopeId={scopeId} toolCalls={thread?.toolCalls === true} source={source} ext={ext} loginItem={loginItem} hidden={hidden} question={questionCard}
        overlay={overlay} viewport={VIEWPORT} emptyText="No messages yet." onScrollerRef={onContainer} following={following} />
    </div>
    </ImageViewerHost>
    </ViewerColors.Provider>
    </DataImagesOnly.Provider>
    </ShareNameRows.Provider>
  );
}
