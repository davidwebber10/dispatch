import { useCallback, useLayoutEffect, useMemo, useRef, type ReactNode } from 'react';
import { MessageScroller } from '@shadcn/react/message-scroller';
import type { ConvItem } from '../api/types';
import { renderMarkdown } from '../lib/markdown';
import { sanitize } from '../lib/sanitizeMarkdown';
import { DataImagesOnly, dropNonDataImages, isDataImage as isDataImageSrc } from '../lib/imagePolicy';
import { renderTimeline, JumpButton, type TimelineExtensions } from '../components/tabs/chat/timeline';
import { WorkingIndicator } from '../components/WorkingIndicator';
import { ImageViewerHost } from '../components/ChatImage';
import { ITEM_ATTR } from './presence/anchors';
import { timelineOf, type ViewItem } from './items';
import { ViewerColors } from './viewerColors';

// The viewer's Pretty transcript is the OWNER'S OWN timeline (viewer parity, owner 2026-12-01: "it
// should use the exact same view"): renderTimeline, the same walk ChatView draws, with the same tool
// rows (name, summary, status, the Input/Output shelf), the same activity fold and same-tool groups,
// the same Markdown with insight callouts and code blocks that scroll sideways. Read-only here:
//   - no `onViewFile` (no "View file"), no login card, no report-status dismiss store of the owner;
//   - the owner's store modules are swapped for src/share/viewerShims in the share build, so the
//     page holds no daemon client (scripts/check-share-bundle.mjs);
//   - images: data: URLs only (lib/imagePolicy.ts DataImagesOnly), never a remote or a relay request.

/**
 * Who wrote a human message: `viewerName` is set for a viewer's message, null for the owner's own.
 * Return null when the reader wrote it (the normal user bubble), else the sender's name and colour.
 */
export type SenderOf = (viewerName: string | null) => { name: string; color: string } | null;
const READER_WROTE_ALL: SenderOf = () => null;

/** A `data:image/…` URL; the only image source the viewer shows (item content is untrusted). */
export const isDataImage = (src: string | undefined): src is string => isDataImageSrc(src);

/**
 * Sanitized Markdown (the app's chokepoint, lib/sanitizeMarkdown.ts), then every <img> whose source is
 * not a data: image is replaced by its alt text, on inert markup: a remote image is never requested.
 * The transcript itself renders through the owner's <Markdown> under DataImagesOnly, the same rule.
 */
export function safeMarkdownHtml(text: string, missing?: (lang: string) => void): string {
  return dropNonDataImages(sanitize(renderMarkdown(text, missing)));
}

/** No page boundaries: the viewer gets the whole journal window at once. */
const NO_BOUNDARIES = new Set<ConvItem>();

/**
 * Human messages as the owner's UserBubble draws them: the reader's own message is the plain user
 * bubble (source 'user'); the owner's and other viewers' messages are a person's bubble (source
 * 'viewer') under the sender's name, in the colour the room gives them (ViewerColors).
 */
type Senders = Map<string | null, ReturnType<SenderOf>>;

/** senderOf's answer for each sender in the items. ShareApp makes a new senderOf on every render (each
 *  pointer frame); the answers, not the function, decide when the timeline is walked again. */
function sendersOf(items: ViewItem[], senderOf: SenderOf): { senders: Senders; key: string } {
  const senders: Senders = new Map();
  for (const it of items) {
    if (it.kind !== 'user') continue;
    const n = it.viewerName ?? null;
    if (!senders.has(n)) senders.set(n, senderOf(n));
  }
  return { senders, key: JSON.stringify([...senders]) };
}

function people(items: ViewItem[], senders: Senders): { shown: ConvItem[]; itemOfShown: (c: ConvItem) => ConvItem; colors: Map<string, string> } {
  const colors = new Map<string, string>();
  const back = new Map<ConvItem, ConvItem>();
  const shown = items.map((it) => {
    if (it.kind !== 'user') return it;
    const from = senders.get(it.viewerName ?? null) ?? null;
    const { viewerName: _v, ...rest } = it;
    const next: ConvItem = from ? { ...rest, source: 'viewer', viewerName: from.name } : { ...rest, source: 'user' };
    if (from && !colors.has(from.name)) colors.set(from.name, from.color);
    back.set(next, it);
    return next;
  });
  return { shown, itemOfShown: (c) => back.get(c) ?? c, colors };
}

export interface PrettyViewProps {
  items: unknown[];
  busy: boolean;
  /** Called with the scrolling element (the presence container). */
  onContainer?: (el: HTMLDivElement | null) => void;
  /** Drawn inside the scrolling element, after the items (the presence layer). */
  overlay?: ReactNode;
  footer?: ReactNode;
  /** Who wrote each human message (default: the reader wrote them all). */
  senderOf?: SenderOf;
}

/** The read-only conversation. Each drawn unit is one `data-share-item` block (the presence anchor). */
export function PrettyView({ items, busy, onContainer, overlay, footer, senderOf = READER_WROTE_ALL }: PrettyViewProps) {
  const timeline = useMemo(() => timelineOf(items), [items]);
  const { senders, key } = sendersOf(timeline.items, senderOf);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `key` stands for `senders` (same answers, same walk)
  const { shown, itemOfShown, colors } = useMemo(() => people(timeline.items, senders), [timeline, key]);
  const colorOf = useCallback((name: string) => colors.get(name), [colors]);

  const ext = useMemo<TimelineExtensions>(() => ({
    // The presence anchor: the journal item of the first ConvItem a unit draws. A flex column, so a
    // bubble inside keeps its own alignment (alignSelf), as in the owner's Chat frame.
    frame: (covered, node) => {
      const id = covered.length ? timeline.itemOf.get(itemOfShown(covered[0])) : undefined;
      if (id === undefined) return node;
      return <div {...{ [ITEM_ATTR]: id }} style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>{node}</div>;
    },
    turnRunning: busy,
  }), [timeline, itemOfShown, busy]);
  const rows = useMemo(() => renderTimeline(shown, undefined, NO_BOUNDARIES, undefined, null, undefined, ext), [shown, ext]);
  // The scrolling element (the presence container) is MessageScroller's Viewport, which takes no ref
  // on React 18: found in the frame after mount.
  const wrap = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    onContainer?.(wrap.current?.querySelector<HTMLDivElement>('.share-scroll') ?? null);
    return () => onContainer?.(null);
  }, [onContainer]);

  return (
    <DataImagesOnly.Provider value>
    <ViewerColors.Provider value={colorOf}>
    <ImageViewerHost>
    <div ref={wrap} className="chat-scope share-pretty">
      <MessageScroller.Provider autoScroll defaultScrollPosition="end" scrollEdgeThreshold={48}>
        <MessageScroller.Root style={{ position: 'relative', flex: 1, minWidth: 0, minHeight: 0, display: 'flex' }}>
          <MessageScroller.Viewport
            className="share-scroll"
            aria-label="Shared thread"
            style={{ position: 'relative', flex: 1, minHeight: 0, overflowY: 'auto', overflowX: 'hidden' }}
          >
            {/* The owner's column (ChatView): 768 wide, 20px sides. Tool rows bleed into the side padding. */}
            <MessageScroller.Content style={{ maxWidth: 768, margin: '0 auto', padding: '24px 20px 24px', display: 'flex', flexDirection: 'column', gap: 16 }}>
              {shown.length === 0 && !busy && <div className="share-empty">No messages yet.</div>}
              {rows}
              {busy && (
                <MessageScroller.Item messageId="__working" style={{ display: 'flex' }}>
                  <WorkingIndicator />
                </MessageScroller.Item>
              )}
              {footer}
            </MessageScroller.Content>
            {overlay}
          </MessageScroller.Viewport>
          <JumpButton />
        </MessageScroller.Root>
      </MessageScroller.Provider>
    </div>
    </ImageViewerHost>
    </ViewerColors.Provider>
    </DataImagesOnly.Provider>
  );
}
