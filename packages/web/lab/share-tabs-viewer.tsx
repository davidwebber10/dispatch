/**
 * Share tabs lab, the VIEWER page (2026-12-02). Dev server with the SHARE config (its viewer shims, as the
 * relay's build), so the page is the viewer page's own code:
 *   npx vite --config vite.share.config.ts --port 5182  ->  /lab/share-tabs-viewer.html?tab=inbox|files|thread
 *   &tabs=inbox,files (default) | inbox | files | none: the tabs the owner turned on
 *   &lightbox=1: open the two-picture Inbox item in the lightbox (desktop: the right column; phone: the Inbox tab)
 * It runs the real ShareApp. `fetch` and `WebSocket` are stand-ins: the socket plays the relay, with the
 * thread, the Inbox tab's cards, and answers to Files requests from a small sample folder. Nothing reaches
 * a daemon or a relay. `?tab=` opens that tab once the page is live.
 */
import { createRoot } from 'react-dom/client';
import '../src/share/styles';
import { ShareApp } from '../src/share/ShareApp';
import { shareItems } from './pointer-data';
import type { Card, FilesEntry } from '../src/share/protocol';

const q = new URLSearchParams(location.search);
const ID = 'w7tq4nb2mzrc';

window.fetch = (async (input: RequestInfo | URL) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const body = url.endsWith('/info') ? { exists: true, title: 'Canadian tax rounding' } : { ok: true, name: 'Ana Ruiz' };
  return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
}) as typeof fetch;

// A small bar chart (per-line against on-the-total tax, 4 orders) for the image card.
const PNG = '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';
const at = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
const cards: Card[] = [
  { id: 'i1', title: 'Rounding rule (CRA)', kind: 'link', at: at(52), body: 'https://www.canada.ca/en/revenue-agency/services/tax/businesses/topics/gst-hst-businesses.html', note: 'Round on the invoice total, not per line.' },
  { id: 'i2', title: 'Run the tax tests', kind: 'command', at: at(40), body: ['npm test -- tax', 'npm run typecheck'] },
  { id: 'i3', title: 'Three-line Quebec order', kind: 'table', at: at(31), body: [['Line', 'Amount', 'GST', 'QST'], ['1', '19.99', '1.00', '1.99'], ['2', '4.49', '0.22', '0.45'], ['3', '0.99', '0.05', '0.10']] },
  { id: 'i4', title: 'Fix: round on the total', kind: 'diff', at: at(22), body: '@@ src/tax/round.ts @@\n-  return lines.map((l) => roundLine(l, rate)).reduce(sum, 0);\n+  return round2(lines.reduce(sum, 0) * rate);' },
  { id: 'i5', title: 'Ship the fix', kind: 'steps', at: at(9), body: [{ text: 'Run the suite.', command: 'npm test' }, { text: 'Open the pull request.' }, { text: 'Ask Jason to check the Quebec case.' }] },
  { id: 'i6', title: 'Summary', kind: 'markdown', at: at(3), body: 'The per-line rounding lost **up to 2 cents** on a 3-line order. The fix rounds once on the total. QST stacks on GST, so both now round on the total.', note: 'From the thread, 3 minutes ago.' },
  { id: 'i7', title: 'Before and after', kind: 'image', at: at(1), body: { mediaType: 'image/png', data: PNG } },
  // One Inbox item with two pictures: the daemon sends a card per picture (`<id>:0`, `<id>:1`).
  { id: 'i8:0', title: 'Checkout, Ontario and Quebec', kind: 'image', at: at(0.5), body: { mediaType: 'image/png', data: PNG }, note: 'Both provinces after the fix.' },
  { id: 'i8:1', title: 'Checkout, Ontario and Quebec', kind: 'image', at: at(0.5), body: { mediaType: 'image/png', data: PNG } },
];
const onTabs = ((q.get('tabs') ?? 'inbox,files') === 'none' ? [] : (q.get('tabs') ?? 'inbox,files').split(','))
  .map((t) => (t === 'inbox' ? 'previews:inbox' : t));

const tree: Record<string, FilesEntry[]> = {
  '': [{ name: 'docs', dir: true }, { name: 'src', dir: true }, { name: 'package.json', dir: false, size: 1184 }, { name: 'README.md', dir: false, size: 2390 }, { name: 'tsconfig.json', dir: false, size: 412 }],
  src: [{ name: 'tax', dir: true }, { name: 'index.ts', dir: false, size: 318 }],
  'src/tax': [{ name: 'ontario.ts', dir: false, size: 702 }, { name: 'quebec.ts', dir: false, size: 951 }, { name: 'round.test.ts', dir: false, size: 2214 }, { name: 'round.ts', dir: false, size: 618 }],
  docs: [{ name: 'rounding.md', dir: false, size: 1530 }],
};
const fileText = 'export const QST = 0.09975;\nexport const GST = 0.05;\n\n/** Tax for a Quebec order: GST and QST, each rounded once on the total. */\nexport function quebecTax(lines: number[]): { gst: number; qst: number } {\n  const total = lines.reduce((a, b) => a + b, 0);\n  return { gst: round2(total * GST), qst: round2(total * QST) };\n}\n\nconst round2 = (n: number) => Math.round(n * 100) / 100;\n';

class LabSocket {
  static OPEN = 1;
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: ((e: { code: number; reason: string }) => void) | null = null;
  constructor() {
    setTimeout(() => {
      this.readyState = 1;
      this.onopen?.();
      const tabs = onTabs;
      this.emit({ t: 'hello', vid: 'v1', name: 'Ana Ruiz', color: '#e5484d', kind: 'pretty', config: { mode: 'view', tools: [], expiresAt: Date.now() + 95 * 60_000, title: 'Canadian tax rounding', tabs }, hostOnline: true });
      this.emit({ t: 'snapshot', kind: 'pretty', title: 'Canadian tax rounding', busy: false, items: shareItems });
      this.emit({ t: 'viewers', list: [{ vid: 'v1', name: 'Ana Ruiz' }, { vid: 'v2', name: 'Jason Detamore' }] });
      this.emit({ t: 'tabs', tabs: [
        { id: 'previews:inbox', label: 'Inbox', icon: 'tray', hint: 'What this thread put in your Inbox. Secrets never show.' },
        { id: 'files', label: 'Files', icon: 'folder', hint: 'The files git tracks in this thread’s folder. Read only.' },
      ] });
      this.emit({ t: 'tab', tab: 'previews:inbox', cards });
      if (q.get('lightbox')) {
        setTimeout(() => {
          (document.querySelector('[data-tab="previews:inbox"]') as HTMLButtonElement | null)?.click();
          setTimeout(() => (document.querySelector('[aria-label="Open 2 images"]') as HTMLButtonElement | null)?.click(), 50);
        }, 50);
        return;
      }
      const want = q.get('tab');
      if (want && want !== 'thread') {
        setTimeout(() => (document.querySelector(`[data-tab="${want === 'inbox' ? 'previews:inbox' : want}"]`) as HTMLButtonElement | null)?.click(), 50);
      }
    }, 0);
  }
  emit(f: unknown) { this.onmessage?.({ data: JSON.stringify(f) }); }
  send(raw: string) {
    const f = JSON.parse(raw) as { t: string; rid?: string; op?: string; path?: string };
    if (f.t !== 'files' || !f.rid) return;
    const path = f.path ?? '';
    const ans = f.op === 'read'
      ? { t: 'files-res', rid: f.rid, vid: 'v1', path, ok: true, file: { name: path.split('/').pop(), text: fileText, size: fileText.length } }
      : tree[path] ? { t: 'files-res', rid: f.rid, vid: 'v1', path, ok: true, entries: tree[path] } : { t: 'files-res', rid: f.rid, vid: 'v1', path, ok: false, error: 'No such folder.' };
    setTimeout(() => this.emit(ans), 60);
  }
  close() { this.readyState = 3; }
}
(window as unknown as { WebSocket: unknown }).WebSocket = LabSocket;

createRoot(document.getElementById('root')!).render(<ShareApp id={ID} />);
