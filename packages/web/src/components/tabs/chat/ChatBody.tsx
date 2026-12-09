import { useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { MessageScroller } from '@shadcn/react/message-scroller';
import type { ConvItem } from '../../../api/types';
import type { NoticeFilter } from '../../../stores/dismissedNotices';
import { threadViewCache } from '../../../lib/threadViewCache';
import { ToolCallsScope } from '../../../lib/toolCallsMode';
import { WorkingIndicator, CompactingBar, ApiRetryIndicator } from '../../WorkingIndicator';
import { Spinner } from '../../common/Spinner';
import { useIsMobile } from '../../../hooks/useIsMobile';
import { renderTimeline, EmptyState, ReconnectingState, StickToEndOnLoad, BootstrapOlderPages, LoadEarlierButton, LoadingOlderPill, JumpButton, ThreadStartMarker, CHAT_VIEWPORT_STYLE, CHAT_COLUMN_STYLE, type TimelineExtensions } from './timeline';

/**
 * ChatBody: the body of a Pretty thread (one renderer, owner 2026-12-02: "why aren't we just using dispatch
 * pretty view again? so there's just one source for it?"). The scroller, the timeline, the compaction split,
 * the working and API-retry rows, the empty state, the open gate, the jump button and the older-pages
 * controls. The owner's ChatView and the share viewer page (share/PrettyView.tsx) both draw it; each fills a
 * ChatBodySource from its own data path (useStructuredChat; share/useShareChatSource.ts).
 *
 * The share build bundles this file. So it imports only modules the viewer bundle may hold (no daemon
 * client): the owner's controls (the interactive question card, the share prompt cards, the presence layer,
 * the name-row provider) come in as slot props. scripts/check-share-bundle.mjs fails the build otherwise.
 */

/** A model call that the CLI retries now (`system/api_retry`). */
export interface ApiRetry { attempt: number; maxRetries: number; errorStatus?: number }

/** Older pages of the transcript (the owner's REST paging). The viewer has none: it gets a bounded snapshot. */
export interface ChatBodyPaging { hasMore: boolean; loadingOlder: boolean; loadOlder: () => void }

/** What the body draws. Both adapters fill it. */
export interface ChatBodySource {
  /** Finished items, already folded. A live adapter may add items that still stream (`streaming` ConvItems). */
  items: ConvItem[];
  /** A turn runs. */
  busy: boolean;
  /** A context compaction runs: the bar, not the Working row. */
  compacting: boolean;
  apiRetry: ApiRetry | null;
  /** The data path is open: an empty list is "no messages yet", else "reconnecting". */
  connected: boolean;
  /** The empty state's model label. */
  model?: string;
  /** The items are a cached copy that the first replay replaces (the owner's view cache). */
  stale?: boolean;
  paging?: ChatBodyPaging;
}

export interface ChatBodyProps {
  /** The thread's id on this page (the owner's terminal id, the viewer's share id): the tool-calls scope and the open gate's key. */
  scopeId: string;
  /** Tool calls shown (true) or hidden (false) by the page, in place of this browser's choice for `scopeId`
   *  (the share viewer follows the owner's choice). Absent: this browser's choice. */
  toolCalls?: boolean;
  source: ChatBodySource;
  ext?: TimelineExtensions;
  onViewFile?: (path: string) => void;
  /** The failed result a sign-in fixes (ext.authCard draws in its place). */
  loginItem?: ConvItem | null;
  /** Items not to draw (the CLI's login-error prose while the signed-out card shows). */
  hidden?: Set<ConvItem>;
  relayName?: string;
  noticeFilter?: NoticeFilter;
  /** Wraps the rows in providers (the owner's name rows). Must add no DOM. */
  rowsWrap?: (rows: ReactNode) => ReactNode;
  /** A question that waits for the person: drawn as the row after the timeline (the owner's card; the viewer's notice). */
  question?: ReactNode;
  /** Rows after the working row, in the scroller's Content (the owner's share prompt cards). */
  trailing?: ReactNode;
  /** Drawn inside the scrolling element, after the Content (a presence layer). */
  overlay?: ReactNode;
  /** The scrolling element's class and label (the viewer page: `share-scroll`, "Shared thread"). */
  viewport?: { className?: string; 'aria-label'?: string };
  /** The empty state's words (default: the owner's "Send a message to start the conversation."). */
  emptyText?: string;
  /** Called with the scrolling element after mount (the presence container, the follow-scroll hook). */
  onScrollerRef?: (el: HTMLDivElement | null) => void;
  /**
   * The viewer follows the owner's scroll (useFollowScroll): the scroller's own stick-to-end is off then. At the
   * end, every new piece of content (a running turn) took the view back to the end, over the follow scroll.
   */
  following?: boolean;
  /**
   * Controls that float at the bottom right, left of the jump-to-latest arrow (a Pretty thread's subagents
   * pill): drawn in Chat's own float dock (EndlessColumn), with the same place and gap. Absent: the arrow alone.
   */
  floatDock?: ReactNode;
}

/**
 * Detect a loadOlder() prepend (items[0] changed, but the array isn't a full reset — the
 * PREVIOUS first item is still present somewhere later on) and remember that previous
 * first item as a permanent group boundary. Without this, renderTimeline's turn-grouping
 * would silently MERGE the newly-prepended older content into whatever group used to start
 * the array — same top-level DOM node, just grown taller in place — which MessageScroller's
 * preserveScrollOnPrepend can't compensate for (it only recognizes a prepend as NEW SIBLING
 * nodes appearing before an unmoved existing one, not an existing node silently growing).
 * Forcing a flush at each boundary turns every older page into its own new sibling group
 * instead, matching what the scroller expects — see its use in renderTimeline. Plain ref
 * writes during render (no effect), because renderTimeline() must see this render's
 * boundary. Shared by every surface that renders through renderTimeline (the thread
 * ChatView and the Control Plane's ConversationStream).
 */
export function usePageBoundaries(items: ConvItem[]): Set<ConvItem> {
  const prevItemsRef = useRef<ConvItem[]>([]);
  const pageBoundariesRef = useRef<Set<ConvItem>>(new Set());
  if (items.length && prevItemsRef.current.length && items[0] !== prevItemsRef.current[0]) {
    pageBoundariesRef.current.add(prevItemsRef.current[0]);
  }
  prevItemsRef.current = items;
  return pageBoundariesRef.current;
}

const NO_HIDDEN = new Set<ConvItem>();

export function ChatBody({ scopeId, toolCalls, source, ext, onViewFile, loginItem = null, hidden = NO_HIDDEN, relayName, noticeFilter, rowsWrap, question, trailing, overlay, viewport, emptyText, onScrollerRef, following = false, floatDock }: ChatBodyProps) {
  const mobile = useIsMobile();
  const { items, busy, compacting, apiRetry, connected, model, stale, paging } = source;
  const hasMore = paging?.hasMore ?? false;
  const loadingOlder = paging?.loadingOlder ?? false;

  const shown = useCallback((list: ConvItem[]) => (hidden.size ? list.filter((it) => !hidden.has(it)) : list), [hidden]);

  // Where the timeline splits while a compaction runs: the item count at the moment
  // `compacting` flipped true, remembered per thread. Turns echoed AFTER that point
  // are ones the CLI is holding on stdin until the compaction ends — rendering them
  // BELOW the CompactingBar (rather than above, in plain arrival order) is what tells
  // the reader "these send when compacting finishes". Render-time mutation is safe
  // here: the write is idempotent for a given (scopeId, compacting) pair, and the
  // data path resets `compacting` on replay/thread switch, which clears the split.
  const compactSplit = useRef<{ id: string; index: number } | null>(null);
  if (compacting) {
    if (!compactSplit.current || compactSplit.current.id !== scopeId) compactSplit.current = { id: scopeId, index: items.length };
  } else {
    compactSplit.current = null;
  }
  const splitIdx = compactSplit.current ? Math.min(compactSplit.current.index, items.length) : null;

  // Reverse-infinite-scroll: fetch the next older page once the reader nears the top.
  // Mirrors ConversationView's own `scrollTop < 120` threshold; MessageScroller.Viewport's
  // `preserveScrollOnPrepend` (below) then holds the reader's visual position across the
  // prepend with no scroll math of our own needed.
  function onViewportScroll(e: React.UIEvent<HTMLDivElement>) {
    if (paging && e.currentTarget.scrollTop < 120 && paging.hasMore && !paging.loadingOlder) paging.loadOlder();
  }

  // loadOlder() page starts, as permanent group boundaries for renderTimeline (see usePageBoundaries).
  const pageBoundaries = usePageBoundaries(items);

  /* The timeline, walked once per change of what it draws (W1-F). The page renders for many
     reasons that do not touch the transcript (busy, the context meter, a question, the reveal
     latch); before this memo each of those walked every item again. The keys are the items
     array, the page boundaries, the split point and the callbacks/filters, all stable between
     such renders. `pageBoundaries` is one Set that usePageBoundaries adds to during render; it
     only grows when `items` changed, and its size is a key as well, so a new boundary is never missed. */
  const boundaryCount = pageBoundaries.size;
  const timeline = useMemo(() => {
    if (splitIdx === null) return renderTimeline(shown(items), onViewFile, pageBoundaries, relayName, loginItem, noticeFilter, ext);
    return (
      <>
        {/* Mid-compaction: the bar is a full-width divider pinned at the point the
            compaction began. Turns echoed after it (held on the CLI's stdin) render
            below, so their position says "queued". The split is render-only — when
            `compacting` clears, the timeline re-merges into one render and tool/result
            pairing across the boundary works again. */}
        {renderTimeline(shown(items.slice(0, splitIdx)), onViewFile, pageBoundaries, relayName, loginItem, noticeFilter, ext)}
        <MessageScroller.Item messageId="__compacting" style={{ display: 'flex' }}>
          <CompactingBar queued={items.length - splitIdx} />
        </MessageScroller.Item>
        {renderTimeline(shown(items.slice(splitIdx)), onViewFile, pageBoundaries, relayName, loginItem, undefined, ext)}
      </>
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps -- boundaryCount stands for the mutable Set
  }, [items, splitIdx, shown, onViewFile, pageBoundaries, boundaryCount, relayName, loginItem, noticeFilter, ext]);

  // Paint-settle gate (back-port of the Control Plane Stream's reveal latch): the scroller
  // stays visibility:hidden until the open/reconnect replay burst settles, so the reader
  // lands at the bottom with zero visible catch-up motion. A pending question forces the
  // view visible — the CLI is parked on stdin, nothing is bursting, and the question must
  // never be swallowed by the gate. See StickToEndOnLoad for the full mechanics.
  // W2-I: a thread this page showed before opens with its cached items (lib/threadViewCache.ts). Nothing is
  // bursting then, so the gate starts open: the content paints in the same frame as the tab switch. The
  // replay that replaces the cached items lands in one render and does not close the gate again.
  const opensFromCache = () => !!(scopeId && threadViewCache.get(scopeId)?.length);
  const [ready, setReady] = useState(opensFromCache);
  const handleReady = useCallback(() => setReady(true), []);
  const hasQuestion = question != null && question !== false;
  // Re-hide on an in-place thread switch — a layout effect so it lands before paint.
  // eslint-disable-next-line react-hooks/exhaustive-deps -- opensFromCache reads the cache for this scopeId
  useLayoutEffect(() => setReady(opensFromCache()), [scopeId]);

  // The scrolling element is MessageScroller's Viewport, which takes no ref on React 18: found after mount.
  const wrap = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    if (!onScrollerRef) return;
    onScrollerRef(wrap.current?.querySelector<HTMLDivElement>(':scope > div > [role="region"]') ?? null);
    return () => onScrollerRef(null);
  }, [onScrollerRef]);

  const rows = <ToolCallsScope threadId={scopeId} shown={toolCalls}>{timeline}</ToolCallsScope>;

  return (
    <MessageScroller.Provider autoScroll={!following} defaultScrollPosition="end" scrollEdgeThreshold={48}>
      {/* The wrapper (not Root) hosts the not-ready spinner so it isn't hidden with the
          scroller; visibility (not display) keeps geometry/scroll math working while hidden. */}
      {/* minWidth: 0 on this row chain is REQUIRED: without it the flex items refuse to
          shrink below their content's min-content width, so one long unbreakable token in
          any message (a joined identifier in inline code) silently widens the whole column
          past a phone's viewport and every paragraph wraps at the token's width instead of
          the screen's (the iPhone SE cut-off bug). Only the wrapper and Root need it — the
          Viewport is overflow-hidden, which already zeroes its automatic minimum size. */}
      <div ref={wrap} style={{ position: 'relative', flex: 1, minWidth: 0, minHeight: 0, display: 'flex' }}>
      <MessageScroller.Root style={{ position: 'relative', flex: 1, minWidth: 0, minHeight: 0, display: 'flex', visibility: ready || hasQuestion ? 'visible' : 'hidden' }}>
        <MessageScroller.Viewport preserveScrollOnPrepend onScroll={paging ? onViewportScroll : undefined} {...viewport} style={CHAT_VIEWPORT_STYLE}>
          {/* Bottom padding matches the top: the last row — usually the Working… indicator —
              used to sit 8px off the composer, which read as cramped on a phone. */}
          {/* The column is shared by the owner and the share viewer page (timeline/column.ts): same width, same breaks. */}
          <MessageScroller.Content style={CHAT_COLUMN_STYLE}>
            {/* Both are gone while a page loads: the scroller anchors a prepend on the top element in
                view, and that must be a message, never a control that stays at the top (a reader at
                the very top would then not keep their place). */}
            {paging && <LoadEarlierButton show={hasMore && !loadingOlder} onClick={paging.loadOlder} />}
            {paging && <ThreadStartMarker show={!hasMore && !loadingOlder && !stale && items.length > 0} />}
            {/* An empty item list means "no messages yet" ONLY when the data path is open.
                While it's still (re)connecting, the history simply hasn't replayed —
                showing "send a message to start" over a thread that may be full of
                messages is a lie, so that state gets a centered reconnect spinner. */}
            {items.length === 0 && !busy && !compacting && (connected ? <EmptyState model={model} text={emptyText} /> : <ReconnectingState />)}
            {rowsWrap ? rowsWrap(rows) : rows}
            {hasQuestion && (
              <MessageScroller.Item messageId="__ask" style={{ display: 'flex' }}>
                {/* The question that waits (the owner answers it here; a viewer reads it). */}
                <div style={{ flex: 1, minWidth: 0 }}>
                  {question}
                </div>
              </MessageScroller.Item>
            )}
            {busy && !compacting && (
              <MessageScroller.Item messageId="__working" style={{ display: 'flex' }}>
                {/* While compacting, the full-width CompactingBar (in the timeline above)
                    owns the state — a second spinner down here would read as "answering". */}
                {apiRetry ? <ApiRetryIndicator retry={apiRetry} /> : <WorkingIndicator />}
              </MessageScroller.Item>
            )}
            {trailing}
          </MessageScroller.Content>
          {/* Not a Content child: the scroller reads Content's children as messages. */}
          {overlay}
        </MessageScroller.Viewport>
        {/* Floating (NOT a Content child — see LoadingOlderPill's doc comment for why)
            "Loading earlier…" pill while a loadOlder() fetch is in flight. */}
        {paging && <LoadingOlderPill show={loadingOlder} />}
        {floatDock ? (
          // Chat's float dock (EndlessColumn): left to right the pill, then the arrow, so the arrow keeps the corner.
          <div data-testid="chat-float-dock"
            style={{ position: 'absolute', right: mobile ? 14 : 18, bottom: 12, zIndex: 5, display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 8 }}>
            {floatDock}
            <JumpButton docked />
          </div>
        ) : <JumpButton />}
        <StickToEndOnLoad terminalId={scopeId} count={items.length} onReady={handleReady} paused={following} />
        {paging && <BootstrapOlderPages hasMore={hasMore} loadingOlder={loadingOlder} loadOlder={paging.loadOlder} />}
      </MessageScroller.Root>
      {!ready && !hasQuestion && (
        <div style={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <Spinner size={20} />
        </div>
      )}
      </div>
    </MessageScroller.Provider>
  );
}
