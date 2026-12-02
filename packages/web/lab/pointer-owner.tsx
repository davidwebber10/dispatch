/**
 * Pointer lab, the OWNER side (share pointer precision, 2026-12-01). Dev server (app config) only:
 *   DISPATCH_API_TARGET=http://127.0.0.1:9 npx vite --port 5181  ->  /lab/pointer-owner.html
 * The owner's chat column as ChatView draws it (the same scroller, the shared column boxes, the same
 * renderTimeline walk over the journal items) with the presence layer. Peers come from window.__lab.
 */
import { createRoot } from 'react-dom/client';
import { useEffect, useMemo, useState } from 'react';
import '@fontsource/ibm-plex-sans/latin-400.css';
import '@fontsource/ibm-plex-sans/latin-500.css';
import '@fontsource/ibm-plex-sans/latin-600.css';
import '@fontsource/jetbrains-mono/latin-400.css';
import '@fontsource/jetbrains-mono/latin-500.css';
import '@fontsource/jetbrains-mono/latin-600.css';
import '../src/theme.css';
import '../src/tailwind.css';
import { MessageScroller } from '@shadcn/react/message-scroller';
import { renderTimeline, CHAT_VIEWPORT_STYLE, CHAT_COLUMN_STYLE } from '../src/components/tabs/chat/timeline';
import { itemsFromEvent } from '../src/lib/convFold';
import { PresenceLayer, anchorFromPoint, type PresencePeer } from '../src/share/presence';
import { shareItems, showMouse, labRunning, type LabApi } from './pointer-data';
import { WorkingIndicator } from '../src/components/WorkingIndicator';
import { ShareNameRows } from '../src/share/ViewerBubble';
import { OWNER_COLOR } from '../src/share/protocol';

// The thread is shared: the owner's chat draws a name row on every message (OwnerNameRows in ChatView).
const NAME_ROWS = { youColor: OWNER_COLOR };

function App() {
  const items = useMemo(() => shareItems.flatMap((it) => itemsFromEvent(it.payload, undefined, it.seq)), []);
  const [peers, setPeers] = useState<PresencePeer[]>([]);
  const [container, setContainer] = useState<HTMLElement | null>(null);
  useEffect(() => {
    (window as unknown as { __lab: LabApi }).__lab = {
      container: () => container, setPeers, showMouse,
      anchorAt: (x, y) => (container ? anchorFromPoint(container, x, y) : null),
    };
  }, [container]);
  const rows = useMemo(() => renderTimeline(items, () => {}, new Set(), undefined, null, undefined, { turnRunning: labRunning }), [items]);
  return (
    <div className="chat-scope" style={{ display: 'flex', flexDirection: 'column', height: '100dvh', minWidth: 0, background: 'var(--color-base)' }}>
      <MessageScroller.Provider defaultScrollPosition="start">
        <div style={{ position: 'relative', flex: 1, minWidth: 0, minHeight: 0, display: 'flex' }}>
          <MessageScroller.Root style={{ position: 'relative', flex: 1, minWidth: 0, minHeight: 0, display: 'flex' }}>
            <MessageScroller.Viewport style={CHAT_VIEWPORT_STYLE}>
              <MessageScroller.Content style={CHAT_COLUMN_STYLE}>
                <ShareNameRows.Provider value={NAME_ROWS}>{rows}</ShareNameRows.Provider>
                {/* ChatView's busy row (?fixture=helper&running=1). */}
                {labRunning && <MessageScroller.Item messageId="__working" style={{ display: 'flex' }}><WorkingIndicator /></MessageScroller.Item>}
              </MessageScroller.Content>
              <span hidden data-presence-marker="" ref={(el) => { const p = el?.parentElement ?? null; if (p !== container) setContainer(p); }} />
              <PresenceLayer peers={peers} container={container} />
            </MessageScroller.Viewport>
          </MessageScroller.Root>
        </div>
      </MessageScroller.Provider>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
