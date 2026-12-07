/**
 * Viewer settings lab (2026-12-02). Dev server with the SHARE config (its viewer shims):
 *   npx vite --config vite.share.config.ts --port 5182  ->  /lab/viewer-settings.html
 * The viewer page frame at the window's width: header, the transcript with the owner's pointer, and the share
 * bar with the settings gear right of the people circles. `?open=1` opens the menu. Sample data only: no socket.
 */
import { createRoot } from 'react-dom/client';
import { useEffect, useState } from 'react';
import '../src/share/styles';
import { PrettyView, type SenderOf } from '../src/share/PrettyView';
import { ShareBar } from '../src/share/ShareBar';
import { OWNER_COLOR } from '../src/share/protocol';
import { viewerColorOf } from '../src/share/colors';
import { useViewerTheme } from '../src/share/theme';
import { PresenceLayer, type PresencePeer } from '../src/share/presence';
import { useFollowSetting } from '../src/share/follow/FollowToggle';
import { SettingsMenu } from '../src/share/settings/SettingsMenu';
import { HIDE_CURSORS_KEY, HIDE_MY_CURSOR_KEY, useViewerFlag } from '../src/share/settings/viewerSettings';
import { shareItems } from './pointer-data';

const owner = { id: 'owner', name: 'David Webber', color: OWNER_COLOR };
const bo = { id: 'v2', name: 'Bo Lee', color: viewerColorOf('v2') };
const ana = { id: 'v1', name: 'Ana Ruiz', color: viewerColorOf('v1') };
const senderOf: SenderOf = (n) => (n === null ? { name: 'David', color: OWNER_COLOR } : { name: n, color: viewerColorOf('v-' + n) });
const open = new URLSearchParams(location.search).get('open') === '1';

function App() {
  useViewerTheme();
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const [follow, setFollow] = useFollowSetting();
  const [hideOthers, setHideOthers] = useViewerFlag(HIDE_CURSORS_KEY);
  const [hideMine, setHideMine] = useViewerFlag(HIDE_MY_CURSOR_KEY);
  const peers: PresencePeer[] = [{ who: owner, cursor: { item: '2', fx: 0.35, fy: 0.3 }, sel: null, at: Date.now() }];
  useEffect(() => {
    if (open) setTimeout(() => document.querySelector<HTMLButtonElement>('[aria-label="Settings"]')?.click(), 300);
  }, []);
  return (
    <div className="share-app share-app--pretty">
      <header className="share-header"><h1 className="share-header__title">Canadian tax rounding</h1></header>
      <div className="share-main">
        <PrettyView items={shareItems} busy={false} senderOf={senderOf} onContainer={setContainer} youColor={ana.color}
          overlay={hideOthers ? null : <PresenceLayer peers={peers} container={container} />} />
      </div>
      <div className="share-bottom">
        <ShareBar people={[owner, bo, ana]} drafts={[]} hostOnline mode="view" selfId="v1"
          settings={<SettingsMenu ownerName={owner.name} followAvailable follow={follow} onFollow={setFollow}
            hideOthers={hideOthers} onHideOthers={setHideOthers} hideMine={hideMine} onHideMine={setHideMine} />} />
      </div>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
