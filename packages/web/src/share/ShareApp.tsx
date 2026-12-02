import { Suspense, lazy, useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import type { Terminal } from '@xterm/xterm';
import { Browsers, Clock, Eye, ChatCircleDots, Key, LinkBreak, WifiSlash } from '@phosphor-icons/react';
import { LIMITS, OWNER_COLOR, colorFor, type Who } from './protocol';
import { getInfo, getMe } from './api';
import { Gate } from './Gate';
import { PrettyView, type SenderOf } from './PrettyView';
import { liveItems } from './liveItems';
import { Composer, PromptTray, type AttachedImage } from './Composer';
import { uploadImage } from './images';
import { ShareBar } from './ShareBar';
import { CliFeed } from './cliFeed';
import { foldItems } from './items';
import { endedCopy, initialState, shareReducer, timeLeft, type MyPrompt, type ShareState } from './state';
import { useShareSocket } from './useShareSocket';
import { PageSeal } from './e2e';
import { forgetShare, keepPin, keptPin, shareKey } from './linkKey';
import { useOlderPages } from './older';
import { useActivitySender } from './activity';
import { useViewerTheme } from './theme';
import { viewerColorOf } from './colors';
import { PresenceLayer, usePointerScreen, usePresenceSender, type PresencePeer } from './presence';
import type { ShareAction } from './state';
import { initialTabs, tabsReducer, visibleTabs } from './tabs/state';
import { THREAD_TAB, TabBar } from './tabs/TabBar';
import { CardList } from './tabs/CardList';
import { InboxRows } from './tabs/InboxRows';
import { SideColumn } from './tabs/SideColumn';
import { useIsMobile } from '../hooks/useIsMobile';
import { FilesPanel } from './tabs/FilesPanel';
import { FollowStopped, useFollowSetting } from './follow/FollowToggle';
import { SettingsMenu } from './settings/SettingsMenu';
import { HIDE_CURSORS_KEY, HIDE_MY_CURSOR_KEY, useViewerFlag } from './settings/viewerSettings';
import { useFollowScroll } from './follow/useFollowScroll';

/** The page's phone width (ShareBar.tsx, share.css): at or below it the tabs; above it the right column. */
const PHONE_MAX = 600;
const INBOX_TAB = 'previews:inbox';

/** xterm only for a CLI share: a Pretty share never downloads it. */
const CliView = lazy(() => import('./CliView').then((m) => ({ default: m.CliView })));


type Phase = { t: 'loading' } | { t: 'missing' } | { t: 'nokey' } | { t: 'nocrypto' } | { t: 'gate'; locked: boolean } | { t: 'live'; seal: PageSeal };

export function EndedScreen({ reason }: { reason?: string }) {
  return (
    <main className="share-center">
      <div className="share-card share-ended" role="status">
        <LinkBreak size={26} className="share-ended__icon" />
        <h1 className="share-gate__title">This share has ended or does not exist</h1>
        <p className="share-gate__lead">{reason ?? 'Ask the owner for a new link.'}</p>
      </div>
    </main>
  );
}

/** A link with no end-to-end key (`#k=`): the thread cannot be opened here. No request goes to the relay. */
export function MissingKeyScreen({ crypto = false }: { crypto?: boolean }) {
  return (
    <main className="share-center">
      <div className="share-card share-ended" role="status">
        <Key size={26} className="share-ended__icon" />
        <h1 className="share-gate__title">{crypto ? 'This browser cannot open this link' : 'This link is missing its key'}</h1>
        <p className="share-gate__lead">{crypto
          ? 'The thread is encrypted, and this browser has no Web Crypto here. Open the link in an up-to-date browser.'
          : 'The thread is encrypted. Its key is the end of the link (after #k=). Ask the owner for the full link.'}</p>
      </div>
    </main>
  );
}

function useNow(ms: number): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), ms); return () => clearInterval(t); }, [ms]);
  return now;
}

function Header({ s }: { s: ShareState }) {
  const now = useNow(30_000);
  const left = timeLeft(s.config?.expiresAt, now);
  const interact = s.config?.mode === 'interact';
  return (
    <header className="share-header">
      <h1 className="share-header__title" title={s.title}>{s.title || 'Shared thread'}</h1>
      <div className="share-header__meta">
        {left && <span className="share-header__left"><Clock size={13} />{left}</span>}
        <span className="share-badge">{interact ? <ChatCircleDots size={13} /> : <Eye size={13} />}{interact ? 'Interact' : 'View only'}</span>
      </div>
    </header>
  );
}

/** The longest prefix of `text` within `max` UTF-8 bytes (a viewer frame over 8 KB closes the socket). */
export function truncateBytes(text: string, max: number): string {
  const enc = new TextEncoder();
  if (enc.encode(text).length <= max) return text;
  let lo = 0, hi = text.length;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (enc.encode(text.slice(0, mid)).length <= max) lo = mid; else hi = mid - 1; }
  return text.slice(0, lo);
}

/** A sent prompt leaves the tray once the thread shows it. */
function visiblePrompts(prompts: MyPrompt[], items: unknown[], me: Who | null): MyPrompt[] {
  if (!prompts.some((p) => p.state === 'sent')) return prompts;
  const echoed = new Set<string>();
  for (const g of foldItems(items).groups) for (const r of g.rows) if (r.kind === 'user' && r.viewerName && (!me || r.viewerName === me.name)) echoed.add((r.text ?? '').trim());
  return prompts.filter((p) => !(p.state === 'sent' && echoed.has(p.text.trim())));
}

function LiveShare({ id, seal, onSignedOut }: { id: string; seal: PageSeal; onSignedOut: () => void }) {
  const theme = useViewerTheme();
  const [s, dispatchShare] = useReducer(shareReducer, initialState);
  // The tabs keep their own state (tabs/state.ts); every socket action goes to both reducers.
  const [tabs, dispatchTabs] = useReducer(tabsReducer, initialTabs);
  const dispatch = useCallback((a: ShareAction) => { dispatchShare(a); dispatchTabs(a); }, []);
  // The share ended: this tab forgets its key and PIN (Fable L7).
  useEffect(() => { if (s.ended) forgetShare(id); }, [s.ended, id]);
  const [activeTab, setActiveTab] = useState<string>(THREAD_TAB);
  const feed = useMemo(() => new CliFeed(), []);
  // The blocks that still stream, as the owner's in-progress items (liveItems.ts); recomputed only when they change.
  const live = useMemo(() => liveItems(s), [s.live, s.liveSeq, s.items]); // eslint-disable-line react-hooks/exhaustive-deps

  const [epoch, setEpoch] = useState(0);
  // The thread's frames do not open with this tab's key and PIN: say so (the page would stay empty).
  const [badKey, setBadKey] = useState(false);
  const onKeyMismatch = useCallback(() => setBadKey(true), []);
  const { send } = useShareSocket(id, true, { dispatch, feed, onSignedOut, seal, onKeyMismatch }, epoch);
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const [term, setTerm] = useState<Terminal | null>(null);
  const localSeq = useRef(0);
  const pointerScreen = usePointerScreen();
  const phone = useIsMobile(PHONE_MAX);

  const interact = s.config?.mode === 'interact' && !s.ended;
  useEffect(() => { document.title = s.title ? `${s.title} — shared thread` : 'Shared thread'; }, [s.title]);
  const ownerName = s.ownerName ?? 'The owner';

  // The settings menu: "Hide other cursors" draws no one's pointer here (nothing is sent); "Don't show my cursor"
  // stops my presence frames. Turning it on stops the sender, whose cleanup sends one `cursor: null, sel: null`,
  // so the others drop my last pointer at once. My name stays in their people list.
  const [hideOthers, setHideOthers] = useViewerFlag(HIDE_CURSORS_KEY);
  const [hideMine, setHideMine] = useViewerFlag(HIDE_MY_CURSOR_KEY);
  usePresenceSender(container, (u) => { send({ t: 'presence', cursor: u.cursor, sel: u.sel }); }, { kind: s.kind ?? 'pretty', term, enabled: !s.ended && s.connected && !hideMine });
  // The owner sees "Viewing now" while this page is visible and focused, else when I was last active.
  useActivitySender((visible) => { send({ t: 'activity', visible }); }, !s.ended && s.connected);

  const onSend = useCallback((text: string): string | null => {
    if (!s.connected) return 'Not connected. Wait a moment and try again.';
    const localId = `l${++localSeq.current}`;
    dispatch({ type: 'send', localId, text, now: Date.now() });
    if (!send({ t: 'prompt', text })) { dispatch({ type: 'local-error', localId, error: 'Not connected. Try again.' }); }
    return null;
  }, [s.connected, send]);

  // A message with an image: upload it first (the room answers a one-use id), then the prompt names it.
  const onSendImage = useCallback(async (text: string, image: AttachedImage): Promise<string | null> => {
    if (!s.connected) return 'Not connected. Wait a moment and try again.';
    const up = await uploadImage(id, image.blob, seal);
    if (!up.ok) return up.error;
    const localId = `l${++localSeq.current}`;
    dispatch({ type: 'send', localId, text, now: Date.now(), image: { url: image.url, width: image.width, height: image.height } });
    if (!send({ t: 'prompt', text, imageId: up.imageId, imageHash: up.imageHash })) { dispatch({ type: 'local-error', localId, error: 'Not connected. Try again.' }); }
    return null;
  }, [id, s.connected, send, seal]);

  // Older pages (Pretty): asked of the owner's computer through the room, as the owner's chat pages its history.
  const paging = useOlderPages(s.older, send, dispatch);
  // Follow the owner's scroll (Pretty only): a deliberate scroll of my own turns it off, with a quiet line.
  const [follow, setFollow] = useFollowSetting();
  const [stopped, setStopped] = useState(false);
  const pretty = s.kind === 'pretty';
  const onManualScroll = useCallback(() => { setFollow(false); setStopped(true); }, [setFollow]);
  const pickFollow = useCallback((on: boolean) => { setFollow(on); setStopped(false); }, [setFollow]);
  useFollowScroll(pretty ? container : null, s.ownerScroll, follow && pretty, onManualScroll);

  const onDraft = useCallback((text: string) => { if (interact) send({ t: 'draft', text: truncateBytes(text, LIMITS.promptMaxBytes - 64) }); }, [interact, send]);

  if (s.ended) return <EndedScreen reason={endedCopy(s.ended)} />;
  if (s.replaced) {
    return (
      <main className="share-center">
        <div className="share-card share-ended" role="status">
          <Browsers size={26} className="share-ended__icon" />
          <h1 className="share-gate__title">This share is open in another tab.</h1>
          <p className="share-gate__lead">One tab at a time can watch. Use this tab and the other one stops.</p>
          <button type="button" className="share-btn share-btn--primary" onClick={() => { dispatch({ type: 'replaced', on: false }); setEpoch((n) => n + 1); }}>Use here</button>
        </div>
      </main>
    );
  }

  // The owner's name comes from the sealed meta only (Fable M1): the plain `who` of a presence or draft frame says 'Owner'.
  const owner: Who = { id: 'owner', name: s.ownerName ?? 'Owner', color: OWNER_COLOR };
  const named = (w: Who): Who => (w.id === 'owner' ? { ...w, name: owner.name } : w);
  const peers: PresencePeer[] = Object.values(s.peers).map((p) => ({ who: named(p.who), cursor: p.cursor, sel: p.sel, at: p.at }));
  const people: Who[] = [owner, ...s.viewers.map((v) => (s.me && v.vid === s.me.id ? s.me : { id: v.vid, name: v.name, color: viewerColorOf(v.vid) }))];
  // The owner's messages and other viewers' messages are other people's; my own echo is mine.
  const senderOf: SenderOf = (viewerName) => {
    if (viewerName === null) return { name: owner.name, color: owner.color };
    if (s.me && viewerName === s.me.name) return null;
    const p = people.find((x) => x.id !== 'owner' && x.name === viewerName);
    return { name: viewerName, color: p?.color ?? colorFor(viewerName) };
  };
  if (s.me && !people.some((p) => p.id === s.me!.id)) people.push(s.me);
  const drafts = Object.values(s.drafts).map((d) => ({ ...d, who: named(d.who) }));
  const prompts = visiblePrompts(s.prompts, s.items, s.me);
  const shownTabs = visibleTabs(tabs);
  // The owner turned the open tab off: back to the thread at once. A desktop has no tabs: the thread is always shown.
  const active = phone && (activeTab === THREAD_TAB || shownTabs.some((t) => t.id === activeTab)) ? activeTab : THREAD_TAB;
  const activeInfo = shownTabs.find((t) => t.id === active);
  const counts: Record<string, number> = {};
  for (const t of shownTabs) if (t.id !== 'files') counts[t.id] = tabs.cards[t.id]?.length ?? 0;
  // A phone or a touch screen draws no one's pointer, highlight or edge marker (it never sends one either);
  // nor does a viewer who chose "Hide other cursors".
  const tabBody = (tabId: string) => (tabId === 'files'
    ? <FilesPanel answers={tabs.files} send={send} online={s.connected && s.hostOnline} />
    : tabId === INBOX_TAB ? <InboxRows cards={tabs.cards[tabId] ?? []} empty="Nothing here yet." />
      : <CardList cards={tabs.cards[tabId] ?? []} empty="Nothing here yet." />);
  const side = !phone && s.me && shownTabs.length > 0;
  const overlay = pointerScreen && !hideOthers ? <PresenceLayer peers={peers} container={container} kind={s.kind ?? 'pretty'} term={term} /> : null;

  return (
    <div className={`share-app share-app--${s.kind ?? 'pretty'}`}>
      <Header s={s} />
      {!s.hostOnline && s.me && (
        <div className="share-offline" role="status"><WifiSlash size={15} />{ownerName} is offline. The thread resumes when their Mac is back.</div>
      )}
      {!s.connected && s.me && s.hostOnline && <div className="share-offline share-offline--quiet" role="status">Reconnecting…</div>}
      {s.notice && <div className="share-offline share-offline--quiet" role="status">{s.notice}</div>}
      {badKey && <div className="share-offline" role="alert"><Key size={15} />This link’s key does not open the thread. Ask the owner for the full link again.</div>}
      {phone && s.me && shownTabs.length > 0 && <TabBar tabs={shownTabs} counts={counts} active={active} onPick={setActiveTab} />}
      {activeInfo && (
        <div className="share-tab-panel" role="tabpanel" aria-label={activeInfo.label}>
          <div className="share-tab-panel__inner">
            {activeInfo.hint && <p className="share-tab-panel__hint">{activeInfo.hint}</p>}
            {tabBody(activeInfo.id)}
          </div>
        </div>
      )}
      <div className={`share-body${side ? ' share-body--side' : ''}`}>
        <div className="share-body__center">
          {/* The transcript stays mounted under a tab, so its scroll place and the terminal survive. */}
          <div className={`share-main${activeInfo ? ' share-main--hidden' : ''}`}>
            {!s.me ? (
              <div className="share-center"><span className="share-shimmer">Connecting…</span></div>
            ) : s.kind === 'cli' ? (
              <Suspense fallback={<div className="share-center"><span className="share-shimmer">Loading the terminal…</span></div>}>
                <CliView feed={feed} size={s.cliSize} theme={theme} onReady={(c, t) => { setContainer(c); setTerm(t); }} overlay={overlay} />
              </Suspense>
            ) : (
              <PrettyView scopeId={`share:${id}`} items={s.items} live={live} busy={s.busy} connected={s.connected} thread={s.thread} ownerName={ownerName} onContainer={setContainer} overlay={overlay} senderOf={senderOf} youColor={s.me?.color} paging={paging} following={follow && pretty} />
            )}
          </div>
          <div className="share-bottom">
            {pretty && stopped && !follow && <FollowStopped onFollow={() => pickFollow(true)} />}
            {interact && (
              <PromptTray prompts={prompts} onDismiss={(localId) => dispatch({ type: 'dismiss', localId })}
                onCancel={(pid) => { send({ t: 'cancel-prompt', pid }); }}
                onEdit={(pid, text) => { send({ t: 'edit-prompt', pid, text }); }} />
            )}
            {interact && <Composer hostOnline={s.hostOnline} ownerName={ownerName} onSend={onSend} onDraft={onDraft} imagesOn={s.kind === 'pretty' && s.images} onSendImage={onSendImage} />}
            {s.me && (
              <ShareBar people={people} drafts={drafts} hostOnline={s.hostOnline} mode={s.config?.mode ?? 'view'} selfId={s.me.id}
                settings={<SettingsMenu ownerName={s.ownerName} followAvailable={pretty} follow={follow} onFollow={pickFollow}
                  hideOthers={hideOthers} onHideOthers={setHideOthers} hideMine={hideMine} onHideMine={setHideMine} />} />
            )}
          </div>
        </div>
        {side && <SideColumn tabs={shownTabs} counts={counts} render={tabBody} />}
      </div>
    </div>
  );
}

/**
 * The share page `/<id>`: the check, the PIN gate, then the live thread. `linkPin` came in the link's `#pin=`,
 * `linkKey` in its `#k=` (the end-to-end key; with neither it nor a key this tab kept, nothing opens).
 */
export function ShareApp({ id, linkPin = null, linkKey = null }: { id: string; linkPin?: string | null; linkKey?: string | null }) {
  useViewerTheme();
  const key = useMemo(() => shareKey(id, linkKey), [id, linkKey]);
  const [phase, setPhase] = useState<Phase>(key ? { t: 'loading' } : { t: 'nokey' });
  // The link PIN is used once (Fable review M1): the first try drops it, so a later gate (after a sign-out) asks for the PIN.
  const [pinFromLink, setPinFromLink] = useState(linkPin);
  const dropLinkPin = useCallback(() => setPinFromLink(null), []);

  /** The thread opens with the key and the PIN (e2e.ts): a browser with no Web Crypto cannot open it. */
  const goLive = useCallback(async (pin: string) => {
    try { setPhase({ t: 'live', seal: await PageSeal.create(id, key!, pin) }); } catch { setPhase({ t: 'nocrypto' }); }
  }, [id, key]);

  const check = useCallback(async () => {
    if (!key) { setPhase({ t: 'nokey' }); return; }
    try {
      const info = await getInfo(id);
      if (!info.exists) { forgetShare(id); setPhase({ t: 'missing' }); return; }
      const me = await getMe(id);
      // Signed in, and this tab has the PIN it joined with: straight in. A new tab joins again (the PIN opens the thread).
      const pin = me.ok ? keptPin(id) : null;
      if (pin) await goLive(pin);
      else setPhase({ t: 'gate', locked: info.locked === true });
    } catch {
      setPhase({ t: 'missing' });
    }
  }, [id, key, goLive]);

  useEffect(() => { void check(); }, [check]);
  const onJoined = useCallback((_name: string, pin: string) => { keepPin(id, pin); void goLive(pin); }, [id, goLive]);

  switch (phase.t) {
    case 'loading': return <main className="share-center"><span className="share-shimmer">Loading…</span></main>;
    case 'missing': return <EndedScreen />;
    case 'nokey': return <MissingKeyScreen />;
    case 'nocrypto': return <MissingKeyScreen crypto />;
    case 'gate': return <Gate id={id} locked={phase.locked} linkPin={pinFromLink} onLinkPinUsed={dropLinkPin} onJoined={onJoined} onEnded={() => { forgetShare(id); setPhase({ t: 'missing' }); }} />;
    case 'live': return <LiveShare id={id} seal={phase.seal} onSignedOut={() => void check()} />;
  }
}
