import { createContext, type CSSProperties, type ReactNode } from 'react';
import { fontVar } from '../lib/fontSize';
import { viewerInitials } from '../lib/shareViewers';

/**
 * A message from another person in a shared thread (a share viewer, owner 2026-12-01). It is a human
 * message, so it sits on the right like the owner's bubble, in the green (accent) family, but in a
 * clear variation: a plain raised surface with no border (owner 2026-12-01: "the green with a border is ugly") and normal text, and the sender's name
 * above it in their pointer color with a small initials dot. The owner's own messages keep the
 * normal user bubble. Theme tokens only, so it reads in light and dark. It takes no store, so the
 * owner's thread view and the viewer page draw the same bubble.
 */
export const VIEWER_BUBBLE_BG = 'var(--color-elevated)';

/**
 * A name row on every human message while the thread is shared (owner 2026-12-02: "yes i want a name row on
 * every message to match"): set on the owner's chat while the thread has a live share, and always on the
 * viewer page. The reader's own messages then read "You" (in `youColor`) above their usual bubble, so both
 * pages draw the same rows and the boxes below line up. Null (the default): no row above one's own message.
 */
export const ShareNameRows = createContext<{ youColor: string } | null>(null);

/** The box of a human message (the name row, then the bubble): one style for every sender, so heights match. */
export function humanMessageBox(grouped: boolean): CSSProperties {
  return { alignSelf: 'flex-end', maxWidth: '82%', display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 6, padding: grouped ? '4px 0 4px' : '8px 0 4px' };
}
export const VIEWER_BUBBLE_BORDER = 'none';

export function ViewerSender({ name, color = 'var(--color-accent)' }: { name: string; color?: string }) {
  return (
    <div data-testid="viewer-sender" style={{ display: 'flex', alignItems: 'center', gap: 6, font: `600 ${fontVar(12)} var(--font-sans)`, color }}>
      <span aria-hidden data-testid="viewer-sender-dot"
        style={{ width: 16, height: 16, borderRadius: '50%', flexShrink: 0, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', background: color, color: 'var(--color-on-accent)', font: `700 ${fontVar(8)} var(--font-sans)` }}>
        {viewerInitials(name)}
      </span>
      {name}
    </div>
  );
}

export function ViewerBubble({ name, color, children, compact = false }: { name: string; color?: string; children: ReactNode; compact?: boolean }) {
  return (
    <>
      <ViewerSender name={name} color={color} />
      <div data-testid="viewer-bubble"
        style={{
          background: VIEWER_BUBBLE_BG, border: VIEWER_BUBBLE_BORDER, color: 'var(--color-text-primary)',
          borderRadius: compact ? 'var(--radius-lg)' : 'var(--radius-md)', padding: compact ? '10px 16px' : '12px 15px',
          font: compact ? `400 ${fontVar(14)}/${fontVar(20)} var(--font-sans)` : `500 ${fontVar(15.5)} var(--font-sans)`,
          lineHeight: compact ? undefined : 1.55, whiteSpace: 'pre-wrap', wordBreak: 'break-word',
        }}>
        {children}
      </div>
    </>
  );
}
