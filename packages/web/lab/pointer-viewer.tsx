/**
 * Pointer lab, the VIEWER side (share pointer precision, 2026-12-01). Dev server with the SHARE config
 * (its viewer shims, as the relay's build), so the page is the viewer page's own code and styles:
 *   npx vite --config vite.share.config.ts --port 5182  ->  /lab/pointer-viewer.html
 * The share page frame (header, PrettyView, a bottom bar of the same height) with the presence layer.
 */
import { createRoot } from 'react-dom/client';
import { useEffect, useState } from 'react';
import '../src/share/styles';
import { PrettyView, type SenderOf } from '../src/share/PrettyView';
import { OWNER_COLOR } from '../src/share/protocol';
import { viewerColorOf } from '../src/share/colors';
import { useViewerTheme } from '../src/share/theme';
import { PresenceLayer, anchorFromPoint, type PresencePeer } from '../src/share/presence';
import { shareItems, showMouse, labBusy, labThread, type LabApi } from './pointer-data';

// The reader is a third person (Ana): the owner's and Jason's messages carry their names, as on the
// share page. ?reader=jason makes Jason the reader (his own message is then his plain bubble).
const reader = new URLSearchParams(location.search).get('reader') === 'jason' ? 'Jason Detamore' : 'Ana Ruiz';
const senderOf: SenderOf = (name) => (name === null ? { name: 'David', color: OWNER_COLOR } : name === reader ? null : { name, color: viewerColorOf('v-' + name) });

function App() {
  useViewerTheme();
  const [peers, setPeers] = useState<PresencePeer[]>([]);
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    (window as unknown as { __lab: LabApi }).__lab = {
      container: () => container, setPeers, showMouse,
      anchorAt: (x, y) => (container ? anchorFromPoint(container, x, y) : null),
    };
  }, [container]);
  return (
    <div className="share-app share-app--pretty">
      <header className="share-header"><h1 className="share-header__title">Canadian tax rounding</h1></header>
      <div className="share-main">
        <PrettyView items={shareItems} busy={labBusy} thread={labThread} ownerName="David" senderOf={senderOf} onContainer={setContainer} overlay={<PresenceLayer peers={peers} container={container} />} />
      </div>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
