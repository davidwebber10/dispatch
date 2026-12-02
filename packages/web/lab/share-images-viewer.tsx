/**
 * Viewer images lab, the VIEWER side (spec docs/superpowers/specs/2026-12-01-share-viewer-images-design.md). Dev
 * server with the SHARE config (its viewer shims, as the relay's build):
 *   npx vite --config vite.share.config.ts --port 5192  ->  /lab/share-images-viewer.html
 * The share page frame with the real PromptTray and Composer. The page draws a sample screenshot on a canvas and
 * attaches it through the composer's own file input, so the chip shows what the real canvas step made.
 * ?tray=0 hides my waiting message with an image. Nothing is uploaded: Send is not wired here.
 */
import { createRoot } from 'react-dom/client';
import { useEffect, useState } from 'react';
import '../src/share/styles';
import { PrettyView, type SenderOf } from '../src/share/PrettyView';
import { Composer, PromptTray } from '../src/share/Composer';
import { OWNER_COLOR } from '../src/share/protocol';
import { viewerColorOf } from '../src/share/colors';
import { useViewerTheme } from '../src/share/theme';
import type { MyPrompt } from '../src/share/state';
import { shareItems } from './pointer-data';

const q = new URLSearchParams(location.search);
const senderOf: SenderOf = (name) => (name === null ? { name: 'David', color: OWNER_COLOR } : { name, color: viewerColorOf('v-' + name) });

/** A sample screenshot: an error dialog over a table, drawn on a canvas (no file from disk). */
function sampleShot(): Promise<Blob> {
  const c = document.createElement('canvas');
  c.width = 1280; c.height = 800;
  const g = c.getContext('2d')!;
  g.fillStyle = '#f4f5f7'; g.fillRect(0, 0, 1280, 800);
  g.fillStyle = '#ffffff'; g.fillRect(60, 60, 1160, 680);
  g.fillStyle = '#1f2937'; g.font = '600 34px sans-serif'; g.fillText('Checkout · Order 10482', 100, 120);
  g.font = '24px sans-serif';
  const rows = [['Adirondack chair', '1', '$249.00'], ['Side table', '2', '$178.00'], ['Cushion', '2', '$64.00'], ['GST 5%', '', '$24.55'], ['QST 9.975%', '', '$48.98']];
  rows.forEach((r, i) => { g.fillStyle = i % 2 ? '#ffffff' : '#f9fafb'; g.fillRect(100, 160 + i * 60, 1080, 60); g.fillStyle = '#374151'; g.fillText(r[0], 120, 200 + i * 60); g.fillText(r[1], 760, 200 + i * 60); g.fillText(r[2], 1000, 200 + i * 60); });
  g.fillStyle = '#fee2e2'; g.fillRect(100, 500, 1080, 150);
  g.fillStyle = '#b91c1c'; g.font = '600 28px sans-serif'; g.fillText('Tax total does not match the order total', 130, 555);
  g.font = '24px monospace'; g.fillText('expected 73.53, got 73.52 (rounded per line)', 130, 605);
  return new Promise((r) => c.toBlob((b) => r(b!), 'image/png'));
}

function App() {
  useViewerTheme();
  const [mine, setMine] = useState<MyPrompt[]>([]);
  useEffect(() => {
    void sampleShot().then((blob) => {
      if (q.get('tray') !== '0') {
        setMine([{ localId: 'l1', pid: 'p1', text: 'This is what I see on the checkout page. Is it the same rounding bug?', state: 'waiting', at: Date.now(), image: { url: URL.createObjectURL(blob), width: 1280, height: 800 } }]);
      }
      // Attach through the composer's own input: the real canvas step runs.
      const input = document.querySelector<HTMLInputElement>('[data-testid="share-attach-input"]');
      if (!input) return;
      const dt = new DataTransfer();
      dt.items.add(new File([blob], 'checkout.png', { type: 'image/png' }));
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
  }, []);
  return (
    <div className="share-app share-app--pretty">
      <header className="share-header"><h1 className="share-header__title">Canadian tax rounding</h1></header>
      <div className="share-main">
        <PrettyView items={shareItems} busy={false} senderOf={senderOf} />
      </div>
      <div className="share-bottom">
        <PromptTray prompts={mine} onDismiss={() => {}} onCancel={() => {}} onEdit={() => {}} />
        <Composer hostOnline ownerName="David" onSend={() => null} onDraft={() => {}} imagesOn onSendImage={async () => 'Not wired in the lab.'} />
      </div>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
