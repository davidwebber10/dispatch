/**
 * Design page for the voice-send options (4.17.0, 2026-11-30). Dev server only:
 *   pnpm --filter web exec vite --port 5199  ->  /lab/voice-sends.html?opt=A|B|C|inbox&view=rows|cards
 * It renders the real VoiceBar, the real option components (VoiceSends.tsx) and the real Inbox plugin
 * view with sample data. No daemon is needed: the Inbox's storage is a stand-in.
 */
import { createRoot } from 'react-dom/client';
import { useState } from 'react';
import '@fontsource/ibm-plex-sans/latin-400.css';
import '@fontsource/ibm-plex-sans/latin-500.css';
import '@fontsource/ibm-plex-sans/latin-600.css';
import '@fontsource/jetbrains-mono/latin-400.css';
import '../src/theme.css';
import '../src/tailwind.css';
import { VoiceBar } from '../src/components/endless/VoiceBar';
import { VoiceSendTray, VoiceSendStack, VoiceSendToast, type VoiceSendItem } from '../src/components/endless/VoiceSends';
import type { VoiceSession } from '../src/hooks/useVoiceSession';
import { createPluginSdk } from '../src/plugins/facade';
import { useProjects } from '../src/stores/projects';
import activate from '../../plugins/previews/web.js';

const q = new URLSearchParams(location.search);
const opt = (q.get('opt') ?? 'A').toUpperCase();
const mobile = window.innerWidth < 700;
const NOW = Date.now();

const ITEMS: VoiceSendItem[] = [
  { id: 'v1', kind: 'url', title: 'PW-4182 · Checkout tax rounding on Canadian orders', url: 'https://polywood.atlassian.net/browse/PW-4182', body: 'In Progress · assigned to Josh · updated 2 hours ago', at: NOW - 6 * 60_000 },
  { id: 'v2', kind: 'markdown', title: 'Meetings this week with the platform team', body: '| Day | Meeting | Time |\n|---|---|---|\n| Mon | Sprint review | 10:00 |\n| Tue | Checkout sync | 14:30 |\n| Thu | Release go/no-go | 09:00 |', at: NOW - 3 * 60_000 },
  { id: 'v3', kind: 'image', title: 'The Adirondack PDP screenshot from the last deploy', url: 'https://picsum.photos/seed/dispatch-pdp/800/500', at: NOW - 90_000 },
  { id: 'v4', kind: 'card', title: 'Email from Jeff Hill: Q4 freight numbers', body: 'Freight is up 6% on last quarter. Jeff wants a decision on the LTL carrier by Friday.', fields: [{ label: 'From', value: 'Jeff Hill' }, { label: 'Received', value: 'Today 8:12' }, { label: 'Thread', value: '4 messages' }], url: 'https://mail.google.com/mail/u/0/#inbox', at: NOW - 20_000 },
];

const fakeVoice: VoiceSession = {
  state: 'speaking', live: true, message: null, problem: null, muted: false,
  start: async () => {}, end: () => {}, interrupt: () => {}, setMuted: () => {}, dismiss: () => {}, getAnalyser: () => null,
};

function Msg({ who, text }: { who: 'you' | 'chat' | 'voice'; text: string }) {
  const mine = who === 'you';
  return (
    <div style={{ display: 'flex', justifyContent: mine ? 'flex-end' : 'flex-start' }}>
      <div style={{ maxWidth: '82%', padding: mine ? '8px 12px' : '2px 0', borderRadius: 'var(--radius-xl)', background: mine ? 'var(--color-elevated)' : 'transparent', color: 'var(--color-text-primary)', font: '400 14.5px/1.55 var(--font-sans)' }}>
        {who === 'voice' && <div style={{ font: '600 11px var(--font-sans)', color: 'var(--color-purple)', marginBottom: 2 }}>Voice</div>}
        {text}
      </div>
    </div>
  );
}

function Talk() {
  const [items, setItems] = useState(ITEMS);
  const [trayOpen, setTrayOpen] = useState(true);
  return (
    <div style={{ height: '100dvh', display: 'flex', background: 'var(--color-base)' }}>
      {!mobile && (
        <aside style={{ width: 248, borderRight: '1px solid var(--color-border)', background: 'var(--color-pane)', padding: 16, color: 'var(--color-text-tertiary)', font: '500 13px var(--font-sans)' }}>
          <div style={{ color: 'var(--color-text-primary)', fontWeight: 600, marginBottom: 16 }}>Dispatch</div>
          {['Chat', 'Inbox', 'Analytics', 'Settings'].map((n) => <div key={n} style={{ padding: '7px 8px', borderRadius: 8, background: n === 'Chat' ? 'var(--color-hover)' : 'transparent', color: n === 'Chat' ? 'var(--color-text-primary)' : undefined }}>{n}</div>)}
        </aside>
      )}
      <main style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
        <header style={{ height: 48, flex: 'none', display: 'flex', alignItems: 'center', padding: '0 16px', borderBottom: '1px solid var(--color-border)', color: 'var(--color-text-primary)', font: '600 15px var(--font-sans)' }}>Chat</header>
        <div style={{ flex: 1, minHeight: 0, overflow: 'auto' }}>
          <div style={{ maxWidth: 760, margin: '0 auto', padding: mobile ? '16px 16px' : '24px 24px', display: 'flex', flexDirection: 'column', gap: 14 }}>
            <Msg who="you" text="What's the status of the Canadian tax rounding ticket?" />
            <Msg who="voice" text="It's in progress with Josh, updated two hours ago. I sent the ticket to your screen." />
            <Msg who="you" text="And what meetings do I have with the platform team this week?" />
            <Msg who="voice" text="Three: the sprint review Monday, the checkout sync Tuesday and the release go/no-go Thursday. The table is on your screen." />
            <Msg who="you" text="Show me the PDP from the last deploy, and did Jeff send the freight numbers?" />
            <Msg who="voice" text="Yes, Jeff's email came in this morning: freight is up six percent. I sent you his email and the screenshot." />
          </div>
        </div>
        <div style={{ flex: 'none', maxWidth: 760, width: '100%', boxSizing: 'border-box', margin: '0 auto', padding: mobile ? '8px 12px 16px' : '8px 24px 20px', display: 'flex', flexDirection: 'column', gap: 8, position: 'relative' }}>
          {opt === 'A' && trayOpen && <VoiceSendTray items={items} mobile={mobile} onClose={() => setTrayOpen(false)} now={NOW} />}
          {opt === 'B' && <VoiceSendStack items={items} mobile={mobile} now={NOW} onDismiss={(id) => setItems(items.filter((x) => x.id !== id))} />}
          {opt === 'B2' && <VoiceSendStackOpen items={items} />}
          {opt === 'C' && <VoiceSendToast item={items[items.length - 1]} holdMs={0} onOpenInbox={() => {}} mobile={mobile} />}
          <VoiceBar voice={fakeVoice} mobile={mobile} />
        </div>
      </main>
    </div>
  );
}

/** Option B with the stack opened (the second screenshot of B). */
function VoiceSendStackOpen({ items }: { items: VoiceSendItem[] }) {
  return <div ref={(el) => { (el?.querySelector('[aria-expanded]') as HTMLButtonElement | null)?.click(); }}><VoiceSendStack items={items} mobile={mobile} now={NOW} /></div>;
}

/** The real Inbox view, with voice items and two thread items, from a stand-in store. */
function inboxView() {
  useProjects.setState({ sessions: [{ id: 's1', name: 'POLYWOOD web' }] as never });
  const iso = (ms: number) => new Date(ms).toISOString();
  const voice = (it: VoiceSendItem) => ({
    id: it.id, source: 'voice', sessionId: 's1', sessionName: 'POLYWOOD web', terminalId: null, terminalLabel: 'Talk',
    title: it.title, note: it.kind === 'url' ? it.body ?? null : null, files: [], createdAt: iso(it.at), seenAt: it.id === 'v4' ? null : 'seen',
    ...(it.kind === 'url' ? { kind: 'link', url: it.url, text: it.url } : it.kind === 'image' ? { kind: 'images', url: it.url } : it.kind === 'markdown' ? { kind: 'doc', text: it.body } : { kind: 'card', text: it.body, url: it.url, fields: it.fields }),
  });
  const docs = [
    ...ITEMS.map(voice),
    { id: 't1', sessionId: 's1', sessionName: 'POLYWOOD web', terminalId: 't1', terminalLabel: 'Fix checkout rounding', title: 'Run the tax tests', kind: 'command', commands: ['pnpm test tax'], text: 'pnpm test tax', note: null, files: [], createdAt: iso(NOW - 40 * 60_000), seenAt: 'seen' },
    { id: 't2', sessionId: 's1', sessionName: 'POLYWOOD web', terminalId: 't2', terminalLabel: 'PDP perf', title: 'Lighthouse report', kind: 'link', url: 'https://debugbear.com/r/abc', text: 'https://debugbear.com/r/abc', note: null, files: [], createdAt: iso(NOW - 70 * 60_000), seenAt: 'seen' },
  ];
  const reg: Record<string, any[]> = { views: [], inspectorTabs: [], projectMenu: [], slots: [] };
  const sdk = createPluginSdk('previews');
  const store = { value: { view: q.get('view') === 'cards' ? 'cards' : 'rows' } };
  (window as any).fetch = async () => ({ ok: true, status: 200, json: async () => ({ secrets: [] }) });
  activate({
    ...sdk,
    settings: { get: async () => store.value, set: async (v: any) => { store.value = v; } },
    docs: { ...sdk.docs, entries: async () => docs.map((v) => ({ key: `preview:${v.id}`, value: v })), set: async () => {}, get: async () => null, delete: async () => {} },
    events: { on: () => () => {} },
    register: (c: Record<string, any[]>) => { for (const k of Object.keys(reg)) reg[k].push(...(c[k] ?? [])); },
  } as never);
  const History = reg.views[0].Component;
  return () => (
    <div style={{ minHeight: '100dvh', background: 'var(--color-base)', display: 'flex', justifyContent: 'center' }}>
      <div style={{ width: '100%', maxWidth: 760, padding: mobile ? '12px 12px' : '24px 24px', boxSizing: 'border-box' }}>
        <div style={{ font: '600 17px var(--font-sans)', color: 'var(--color-text-primary)', margin: '0 0 12px 2px' }}>Inbox</div>
        <History />
      </div>
    </div>
  );
}

const Root = opt === 'INBOX' ? inboxView() : Talk;
createRoot(document.getElementById('root')!).render(<Root />);
