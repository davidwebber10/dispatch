import type { CSSProperties } from 'react';

// The chat column, in ONE place (share pointer precision, owner 2026-12-01: "the two screens need to
// have the exact same layout and sizing otherwise it won't match up"). The owner's ChatView and the
// share viewer page (src/share/PrettyView.tsx) both draw the timeline inside these two boxes, so at
// the same width the rows break their lines at the same words and a pointer lands on the same letter.

/** The scrolling viewport (MessageScroller.Viewport): the presence container on both pages. */
export const CHAT_VIEWPORT_STYLE: CSSProperties = { position: 'relative', flex: 1, minHeight: 0, overflowY: 'auto', overflowX: 'hidden' };

/** The column of rows (MessageScroller.Content): 768 wide at most, 20px sides; tool rows bleed into the sides. */
export const CHAT_COLUMN_STYLE: CSSProperties = { maxWidth: 768, margin: '0 auto', padding: '24px 20px 24px', display: 'flex', flexDirection: 'column', gap: 16 };
