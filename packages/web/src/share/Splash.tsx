import { useEffect, useMemo, useState } from 'react';
import { ArrowRight, Check, Copy, GithubLogo, LockKey, ShieldCheck, UsersThree } from '@phosphor-icons/react';
import { OWNER_COLOR, PRESENCE_COLORS, SHARE_ID_RE, type Who } from './protocol';
import { PrettyView } from './PrettyView';
import { ShareBar, type ShareBarDraft } from './ShareBar';
import { PresenceLayer, type PresencePeer } from './presence';
import { useViewerTheme } from './theme';

// The relay's home page. Generic: every Dispatch owner runs their own relay on their own domain, so
// the page names the place by location.host and nothing else.

export const REPO_URL = 'https://github.com/davidwebber10/dispatch';
export const DEPLOY_COMMAND = './bin/dispatch share-server deploy --domain <your-domain>';

/** A share id from a pasted link ("https://x.y/abcdefgh2345") or a bare 12-character code; else null. */
export function shareIdFrom(input: string): string | null {
  const t = input.trim().toLowerCase();
  if (SHARE_ID_RE.test(t)) return t;
  const m = /(?:^|\/)([a-z2-7]{12})(?:[/?#]|$)/.exec(t);
  return m ? m[1] : null;
}

function reducedMotion(): boolean {
  try { return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { return false; }
}

// ---- the demo thread ------------------------------------------------------------------------------

const user = (seq: number, text: string, meta?: Record<string, unknown>) =>
  ({ id: String(seq), seq, payload: { type: 'user', message: { role: 'user', content: text }, ...(meta ? { meta } : {}) } });
const assistant = (seq: number, content: unknown[]) =>
  ({ id: String(seq), seq, payload: { type: 'assistant', uuid: `d${seq}`, message: { role: 'assistant', content } } });

export const DEMO_ITEMS: unknown[] = [
  user(1, 'The checkout test fails on CI but passes on my machine. Can you find out why?'),
  assistant(2, [
    { type: 'text', text: 'I will run the test the way CI runs it, with the **production build** and a clean cache.' },
    { type: 'tool_use', id: 'demo-t1', name: 'Bash', input: { command: 'npm run build && npm test -- checkout.spec.ts' } },
  ]),
  { id: '3', seq: 3, payload: { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'demo-t1', content: 'FAIL checkout.spec.ts\n  expected 3 items, got 2' }] } } },
  assistant(4, [{ type: 'text', text: 'Found it. The cart reads the **tax rate** before the locale loads, so the third line item is dropped. A fix is to wait for `locale.ready()` in `cart.ts`.' }]),
  user(5, '[Shared viewer Mia] Does the same race happen on the order page?', { source: 'viewer', viewerName: 'Mia' }),
];

const PEOPLE: Who[] = [
  { id: 'owner', name: 'David', color: OWNER_COLOR },
  { id: 'v-mia', name: 'Mia', color: PRESENCE_COLORS[7] },
  { id: 'v-sam', name: 'Sam', color: PRESENCE_COLORS[3] },
];

/** The scripted paths: one anchor per beat for each pointer (item id, fractions of its box). */
const PATHS: Record<string, [string, number, number][]> = {
  owner: [['2', 0.62, 0.3], ['2', 0.5, 0.82], ['4', 0.3, 0.4], ['4', 0.7, 0.55], ['2', 0.2, 0.5]],
  'v-mia': [['4', 0.45, 0.25], ['4', 0.58, 0.3], ['4', 0.66, 0.32], ['5', 0.8, 0.6], ['4', 0.5, 0.28]],
  'v-sam': [['1', 0.75, 0.6], ['2', 0.85, 0.15], ['3', 0.5, 0.5], ['2', 0.9, 0.6], ['1', 0.4, 0.55]],
};
const BEAT_MS = 1500;
const DRAFT = 'Could we also add a test for the slow locale case?';

function useDemo(still: boolean) {
  const [beat, setBeat] = useState(0);
  const [typed, setTyped] = useState(still ? 32 : 0);
  useEffect(() => {
    if (still) return;
    const b = setInterval(() => setBeat((n) => n + 1), BEAT_MS);
    const t = setInterval(() => setTyped((n) => (n >= DRAFT.length + 12 ? 0 : n + 1)), 110);
    return () => { clearInterval(b); clearInterval(t); };
  }, [still]);
  const now = Date.now();
  const peers: PresencePeer[] = PEOPLE.map((who) => {
    const path = PATHS[who.id];
    const [item, fx, fy] = path[beat % path.length];
    // Mia selects "reads the tax rate before the locale loads" while she reads.
    const sel = who.id === 'v-mia' && beat % path.length < 3 ? { item: '4', start: 19, end: 61 } : null;
    return { who, cursor: { item, fx, fy }, sel, at: now };
  });
  const drafts: ShareBarDraft[] = typed > 0 ? [{ who: PEOPLE[2], text: DRAFT.slice(0, Math.min(typed, DRAFT.length)), at: now }] : [];
  return { peers, drafts };
}

function Demo() {
  const still = useMemo(reducedMotion, []);
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const { peers, drafts } = useDemo(still);
  return (
    <div className="splash-demo" aria-label="A demo of a shared thread" role="img">
      <div className="splash-demo__chrome">
        <span className="splash-demo__dot" /><span className="splash-demo__dot" /><span className="splash-demo__dot" />
        <span className="splash-demo__title">Fix the flaky checkout test</span>
      </div>
      <div className="splash-demo__body" aria-hidden="true">
        <PrettyView items={DEMO_ITEMS} busy={false} onContainer={setContainer}
          overlay={<PresenceLayer container={container} peers={peers} staleMs={Number.POSITIVE_INFINITY} idleMs={Number.POSITIVE_INFINITY} />} />
      </div>
      <div aria-hidden="true"><ShareBar people={PEOPLE} drafts={drafts} hostOnline mode="interact" selfId="v-sam" draftTtlMs={Number.POSITIVE_INFINITY} /></div>
    </div>
  );
}

// ---- the page -------------------------------------------------------------------------------------

function JoinField() {
  const [value, setValue] = useState('');
  const [error, setError] = useState(false);
  const go = () => {
    const id = shareIdFrom(value);
    if (!id) { setError(true); return; }
    window.location.assign(`/${id}`);
  };
  return (
    <form className="splash-join" onSubmit={(e) => { e.preventDefault(); go(); }}>
      <label htmlFor="splash-link" className="splash-join__label">Have a link?</label>
      <div className="splash-join__row">
        <input id="splash-link" className="share-input" placeholder="Paste a share link or a 12-character code" value={value}
          aria-invalid={error || undefined} aria-describedby={error ? 'splash-link-error' : undefined}
          onChange={(e) => { setValue(e.target.value); setError(false); }} autoComplete="off" spellCheck={false} />
        <button type="submit" className="share-btn share-btn--primary splash-join__go" aria-label="Open the share"><ArrowRight size={16} weight="bold" /></button>
      </div>
      {error && <div id="splash-link-error" className="share-gate__error" role="alert">That is not a share link. A code has 12 letters and digits.</div>}
    </form>
  );
}

function CopyCommand() {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try { await navigator.clipboard.writeText(DEPLOY_COMMAND); setCopied(true); setTimeout(() => setCopied(false), 1600); } catch { /* no clipboard */ }
  };
  return (
    <div className="splash-cmd">
      <code>{DEPLOY_COMMAND}</code>
      <button type="button" className="share-icon-btn splash-cmd__copy" onClick={() => void copy()} aria-label={copied ? 'Copied' : 'Copy the command'}>
        {copied ? <Check size={15} weight="bold" /> : <Copy size={15} />}
      </button>
    </div>
  );
}

export function Splash() {
  useViewerTheme();
  const host = typeof location !== 'undefined' ? location.host : '';
  useEffect(() => { if (host) document.title = host; }, [host]);
  return (
    <div className="splash">
      <div className="splash-bg" aria-hidden="true" />
      <main className="splash-main">
        <section className="splash-hero">
          <div className="splash-hero__text">
            <p className="splash-kicker"><UsersThree size={15} weight="bold" />Live thread sharing</p>
            <h1 className="splash-host">{host}</h1>
            <p className="splash-lead">A private window into a live Dispatch thread, shared by its owner.</p>
            <JoinField />
          </div>
          <Demo />
        </section>
        <section className="splash-own">
          <h2 className="splash-own__title">Run your own</h2>
          <p className="splash-own__lead">This relay belongs to one Dispatch owner. Your Mac connects out to it; nobody connects in. Deploy your own on your domain with one command:</p>
          <CopyCommand />
          <a className="splash-own__link" href={REPO_URL} target="_blank" rel="noopener noreferrer"><GithubLogo size={16} />Dispatch on GitHub</a>
        </section>
      </main>
      <footer className="splash-footer">
        <ShieldCheck size={15} /><span>Private by design: no accounts, no tracking. Links need a PIN.</span><LockKey size={15} />
      </footer>
    </div>
  );
}
