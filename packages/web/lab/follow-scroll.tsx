/**
 * Follow the owner's scroll lab (2026-12-02). Dev server with the SHARE config (its viewer shims):
 *   npx vite --config vite.share.config.ts --port 5182  ->  /lab/follow-scroll.html
 * Left: the owner's transcript (wide), with the owner's scroll sender. Right: a viewer page at phone width,
 * with the "Follow David's scroll" switch in the share bar's settings menu (the gear). A React state stands in for the daemon and the relay.
 * Sample data only: no socket. `window.__lab.ownerScroll(y)` scrolls the owner pane.
 */
import { createRoot } from 'react-dom/client';
import { useCallback, useEffect, useState } from 'react';
import '../src/share/styles';
import { PrettyView, type SenderOf } from '../src/share/PrettyView';
import { ShareBar } from '../src/share/ShareBar';
import { OWNER_COLOR, type ScrollFrame } from '../src/share/protocol';
import { viewerColorOf } from '../src/share/colors';
import { useViewerTheme } from '../src/share/theme';
import { FollowStopped, useFollowSetting } from '../src/share/follow/FollowToggle';
import { SettingsMenu } from '../src/share/settings/SettingsMenu';
import { useFollowScroll } from '../src/share/follow/useFollowScroll';
import { useOwnerScrollSender } from '../src/share/follow/useOwnerScrollSender';
import { shareItems } from './pointer-data';

const owner = { id: 'owner', name: 'David Webber', color: OWNER_COLOR };
const ana = { id: 'v1', name: 'Ana Ruiz', color: viewerColorOf('v1') };
const senderOf: SenderOf = (n) => (n === null ? { name: 'David', color: OWNER_COLOR } : { name: n, color: viewerColorOf('v-' + n) });
const ownerSenderOf: SenderOf = (n) => (n === null ? null : { name: n, color: viewerColorOf('v-' + n) });

function App() {
  useViewerTheme();
  const [ownerBox, setOwnerBox] = useState<HTMLDivElement | null>(null);
  const [viewerBox, setViewerBox] = useState<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<ScrollFrame | null>(null);
  const [frames, setFrames] = useState(0);
  const send = useCallback((f: ScrollFrame) => { setPos(f); setFrames((n) => n + 1); }, []);
  useOwnerScrollSender(ownerBox, send, true);
  const [follow, setFollow] = useFollowSetting();
  const [hideOthers, setHideOthers] = useState(false);
  const [hideMine, setHideMine] = useState(false);
  const [stopped, setStopped] = useState(false);
  const onManual = useCallback(() => { setFollow(false); setStopped(true); }, [setFollow]);
  const pick = useCallback((on: boolean) => { setFollow(on); setStopped(false); }, [setFollow]);
  useFollowScroll(viewerBox, pos, follow, onManual);
  useEffect(() => {
    (window as unknown as { __lab: unknown }).__lab = {
      ownerScroll: (y: number) => { if (ownerBox) ownerBox.scrollTop = y; },
      ownerEnd: () => { if (ownerBox) ownerBox.scrollTop = ownerBox.scrollHeight; },
      viewer: () => viewerBox, owner: () => ownerBox,
    };
  }, [ownerBox, viewerBox]);
  return (
    <div style={{ display: 'flex', gap: 16, height: '100vh', padding: 16, background: 'var(--color-base)', boxSizing: 'border-box' }}>
      <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', border: '1px solid var(--color-border)', borderRadius: 'var(--radius-md)', overflow: 'hidden' }}>
        <div className="share-header"><h1 className="share-header__title">Owner (David), wide</h1><span className="share-badge">scroll frames sent: {frames}</span></div>
        <div className="share-main"><PrettyView items={shareItems} busy={false} senderOf={ownerSenderOf} onContainer={setOwnerBox} /></div>
      </div>
      <div className="share-app share-app--pretty" style={{ width: 390, flex: 'none', height: '100%', border: '1px solid var(--color-border)', borderRadius: 'var(--radius-md)', overflow: 'hidden' }}>
        <header className="share-header"><h1 className="share-header__title">Canadian tax rounding</h1></header>
        <div className="share-main"><PrettyView items={shareItems} busy={false} senderOf={senderOf} onContainer={setViewerBox} youColor={ana.color} /></div>
        <div className="share-bottom">
          {stopped && !follow && <FollowStopped onFollow={() => pick(true)} />}
          <ShareBar people={[owner, ana]} drafts={[]} hostOnline mode="view" selfId="v1"
            settings={<SettingsMenu ownerName={owner.name} followAvailable follow={follow} onFollow={pick}
              hideOthers={hideOthers} onHideOthers={setHideOthers} hideMine={hideMine} onHideMine={setHideMine} />} />
        </div>
      </div>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
