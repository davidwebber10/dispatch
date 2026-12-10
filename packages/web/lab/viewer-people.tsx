/**
 * Viewer people bar lab (2026-12-02): the viewer page's share bar with people as circles. Dev server with the
 * SHARE config (its viewer shims, as the relay's build):
 *   npx vite --config vite.share.config.ts --port 5182  ->  /lab/viewer-people.html?open=v2|owner|v1
 * Two people type (the owner and Bo Lee); `open` clicks that circle once the page draws. `mode=view` for a View
 * only room, `offline=1` for the owner offline. Sample data only: no socket, no relay.
 */
import { createRoot } from 'react-dom/client';
import { useEffect, useState } from 'react';
import '../src/share/styles';
import { PrettyView } from '../src/share/PrettyView';
import { Composer } from '../src/share/Composer';
import { ShareBar } from '../src/share/ShareBar';
import { OWNER_COLOR } from '../src/share/protocol';
import { viewerColorOf } from '../src/share/colors';
import { useViewerTheme } from '../src/share/theme';
import { shareItems } from './pointer-data';

const q = new URLSearchParams(location.search);
const mode = q.get('mode') === 'view' ? 'view' : 'interact';
const owner = { id: 'owner', name: 'David Webber', color: OWNER_COLOR };
const ana = { id: 'v1', name: 'Ana Ruiz', color: viewerColorOf('v1') };
const bo = { id: 'v2', name: 'Bo Lee', color: viewerColorOf('v2') };
const jay = { id: 'v3', name: 'Jason Detamore', color: viewerColorOf('v3') };

function App() {
  useViewerTheme();
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, []);
  useEffect(() => {
    const id = q.get('open');
    if (!id) return;
    const t = setTimeout(() => (document.querySelector(`[data-testid="share-bar-person"][data-person="${id}"]`) as HTMLElement | null)?.click(), 300);
    return () => clearTimeout(t);
  }, []);
  const drafts = [
    { who: bo, text: 'Can we round down to the cent before the GST line, or does CRA want the total rounded once at the end?', at: now },
    { who: owner, text: 'I think the second one', at: now },
  ];
  return (
    <div className="share-app share-app--pretty">
      <header className="share-header"><h1 className="share-header__title">Canadian tax rounding</h1></header>
      <div className="share-main">
        <PrettyView items={shareItems} busy={false} senderOf={(n) => (n === null ? { name: owner.name, color: owner.color } : { name: n, color: viewerColorOf('v-' + n) })} />
      </div>
      <div className="share-bottom">
        {mode === 'interact' && <Composer hostOnline ownerName="David" onSend={() => null} onDraft={() => {}} />}
        <ShareBar people={[owner, ana, bo, jay]} drafts={drafts} hostOnline={q.get('offline') !== '1'} mode={mode} selfId="v1" />
      </div>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
