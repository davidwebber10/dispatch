import { useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, MouseEvent, ReactNode } from 'react';
import { ArrowUpRight, CaretLeft, CaretRight, Check, CheckCircle, CircleNotch, ClipboardText, Copy, Key, LinkSimple, Minus, X } from '@phosphor-icons/react';
import { api } from '../../api/client';
import { useAuth } from '../../stores/auth';
import { useSettings } from '../../stores/settings';
import { useTabs, findTerminal } from '../../stores/tabs';
import { useViewing } from '../../stores/viewing';
import { useIsMobile } from '../../hooks/useIsMobile';
import { copyText } from '../../lib/clipboard';
import { isHosted, usesPlainWording } from '../../lib/hostContext';
import { callbackAddress, hostOf, isLoopback, looksLikeAddress, signInSite } from '../../lib/signInSite';
import type { AuthRequest } from '../../api/types';
import { fontVar, fontVarInput } from '../../lib/fontSize';
import { PHONE_HEADER_H } from '../layout/headerButton';
import { Button, IconButton } from '../ui';

/**
 * Mirrors AUTH_SIGNALS in core's auth/url-detect.ts (web cannot import core). The
 * terminal-output scanner only ever relays sign-in URLs, but the open/$BROWSER shims relay
 * ANY http(s) URL an agent opens — a docs page, an artifact preview — so those need the URL
 * itself to say whether this is a sign-in or just a link.
 */
const AUTH_SIGNALS = [
  'oauth', 'authorize', 'auth/', 'auth.', '/auth', 'login', 'signin', 'sign-in', 'sign_in',
  'device', 'verify', 'activate', 'user_code', 'usercode', 'sso', 'connect/token',
];

function isSignIn(req: AuthRequest): boolean {
  if (req.source === 'terminal-output') return true;
  const hay = req.url.toLowerCase();
  return AUTH_SIGNALS.some((s) => hay.includes(s));
}

const isOutstanding = (r: AuthRequest) => r.status === 'pending' || r.status === 'opened';

/**
 * Arrival order, oldest first. The store keeps the newest first AND moves a request to the
 * front each time it changes, so opening a link put it straight back on top: the card could
 * never get past the first one. Ordering by createdAt keeps "2 of 3" on the same link.
 */
const byArrival = (a: AuthRequest, b: AuthRequest) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);

/**
 * The steps of a sign-in. `start`: copy or open the link. `finish`: a browser on the daemon's own Mac,
 * where the callback reaches the CLI by itself (the daemon never sees it, so the user presses Done).
 * `paste`: every other browser, which lands on a localhost page it cannot load.
 */
type Step = 'start' | 'finish' | 'paste';

/** What the user did on one link. `step` is unset until they move: an opened link then starts past `start`. */
interface Form { cb: string; err: string | null; busy: boolean; step?: Step; copied?: boolean; manual?: boolean }
const EMPTY_FORM: Form = { cb: '', err: null, busy: false };

/** How far apart a retired sign-in and its replacement can be, by the server's clock. */
const REPLACE_WINDOW_MS = 5000;

function endpointOf(url: string): string | null {
  try {
    const u = new URL(url);
    return u.origin + u.pathname;
  } catch {
    return null;
  }
}

const errText = (e: any) => String(e?.message ?? e).replace(/^.*? failed: \d+ — /, '');

const COPIED_MS = 2000;
const SENT_MS = 3000;
const NOT_THE_ADDRESS = 'This is not the page address. The correct address starts with localhost.';

/** `navigator.clipboard` does not exist on a plain http address (a tailnet name), so ask at render. */
const canReadClipboard = () => typeof navigator !== 'undefined' && typeof navigator.clipboard?.readText === 'function';
const pageOnThisMachine = () => { try { return isLoopback(window.location.hostname) && !isHosted(); } catch { return false; } };

/** The phone header is calc(PHONE_HEADER_H + env(safe-area-inset-top)) tall: the banner starts under it,
 *  so the header and the tab bar stay tappable. */
const BELOW_HEADER = `calc(${PHONE_HEADER_H} + env(safe-area-inset-top) + 6px)`;

const surface: CSSProperties = {
  boxSizing: 'border-box', background: 'var(--color-elevated)', border: '1px solid var(--color-border-hover)',
  borderRadius: 'var(--radius-lg)', boxShadow: '0 20px 60px -20px var(--color-shadow-strong)',
};
const lead: CSSProperties = { width: 22, marginRight: 10, flexShrink: 0, display: 'flex', justifyContent: 'center' };
const oneLine: CSSProperties = { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' };

/** Two lines: a name, and a quiet line under it. `thread` names the thread when it is not the one on screen.
 *  `wrap` is for a step's own words: they must stay readable whole at the largest text size. */
function Title({ main, sub, thread, host, width, wrap }: { main: string; sub?: string; thread?: string; host?: string; width?: number; wrap?: boolean }) {
  const line = wrap ? null : oneLine;
  return (
    <div style={{ minWidth: 0, ...(width ? { flex: 'none', width } : { flex: 1 }) }}>
      <div style={{ ...line, font: `600 ${fontVar(15)}/1.3 var(--font-sans)`, color: 'var(--color-text-primary)' }}>
        {main}{thread && <span style={{ fontWeight: 400, color: 'var(--color-text-secondary)' }}> · {thread}</span>}
      </div>
      {host
        // Cut at the START when it is too long: the end of a host says whose page it is.
        ? <div data-testid="auth-banner-host" style={{ ...oneLine, direction: 'rtl', textAlign: 'left', font: `400 ${fontVar(11.5)}/1.45 var(--font-mono)`, color: 'var(--color-text-secondary)' }}><bdi dir="ltr">{host}</bdi></div>
        : <div style={{ ...line, font: `400 ${fontVar(12.5)}/1.35 var(--font-sans)`, color: 'var(--color-text-secondary)' }}>{sub}</div>}
    </div>
  );
}

/**
 * The sign-in banner (B2, owner 2026-12-31): a slim two-row card on a phone, one row on a desktop. It names
 * the site instead of printing its long address, and moves from "open the link" to "paste the page address".
 */
export function AuthBanner() {
  // Select the STABLE array and derive here. A selector that returns `.filter(...)` hands
  // zustand a new array every render, so its snapshot never settles and React loops until
  // it throws "Maximum update depth exceeded".
  const requests = useAuth((s) => s.requests);
  const pending = useMemo(() => requests.filter(isOutstanding).sort(byArrival), [requests]);
  // The ids that were outstanding when the user minimized. A link outside that set re-opens
  // the card on that link: a pending login the user has never seen must not stay hidden
  // behind an old minimize, or behind the link that was on screen before it.
  const [minimizedIds, setMinimizedIds] = useState<string[] | null>(null);
  const unseen = minimizedIds ? pending.find((r) => !minimizedIds.includes(r.id)) : undefined;
  // Which link is on screen. Kept by id so a status change or a new arrival never moves the
  // user off it; the index is the fallback when that link leaves (dismissed, timed out), so
  // the card shows the one that took its place instead of jumping back to the first.
  const [at, setAt] = useState<{ id: string | null; index: number }>({ id: null, index: 0 });
  // A CLI that restarts its sign-in (an MCP reconnect) retires the link on screen and opens a
  // new one from the same thread. The server sends the two events back to back, so the card
  // first falls back to another link. Remember the thread and the address, and show the new
  // link when it lands. Same rule as the server's (same terminal + same origin and path), so a
  // docs link the same thread queued a moment earlier is not taken for the replacement.
  // Only a link newer than the one that left counts, and never one the user closed here.
  const [follow, setFollow] = useState<{ id: string; terminalId: string; endpoint: string; createdAt: string; leftAt: number } | null>(null);
  const successor = follow
    ? pending.find((r) => r.id !== follow.id && r.terminalId === follow.terminalId && endpointOf(r.url) === follow.endpoint
      && r.createdAt > follow.createdAt && Math.abs(Date.parse(r.createdAt) - follow.leftAt) <= REPLACE_WINDOW_MS)
    : undefined;
  // Links the user dismissed in this window: the user said no, so no replacement to follow. Kept
  // only until the link has left. A Forward is not a no: a newer link from the same thread and
  // page soon after one means the token exchange failed and the CLI retried, so follow it.
  const dismissedHere = useRef(new Set<string>());
  const wantId = unseen?.id ?? successor?.id ?? at.id;
  const found = pending.findIndex((r) => r.id === wantId);
  const index = found >= 0 ? found : Math.max(0, Math.min(at.index, pending.length - 1));
  const req = pending[index] as AuthRequest | undefined;
  // Remember what is really on screen. After a fallback, `at` still names the link that left,
  // and the next arrival would then win the stale index instead of keeping this link.
  // An empty list starts over, so the next burst opens on 1 of N, not on the old last index.
  useEffect(() => {
    if (at.id && !pending.some((r) => r.id === at.id)) {
      const left = requests.find((r) => r.id === at.id);
      const endpoint = left ? endpointOf(left.url) : null;
      if (left?.terminalId && endpoint && !dismissedHere.current.has(left.id)) {
        setFollow({ id: left.id, terminalId: left.terminalId, endpoint, createdAt: left.createdAt, leftAt: Date.parse(left.updatedAt) });
      }
    }
    if (successor && req?.id === successor.id) setFollow(null);
    if (req) {
      if (req.id !== at.id || index !== at.index) setAt({ id: req.id, index });
    } else {
      if (at.id !== null || at.index !== 0) setAt({ id: null, index: 0 });
      // An empty list starts over: the next burst opens on 1 of N, not on a late replacement.
      if (follow) setFollow(null);
    }
  }, [req, index, at.id, at.index, pending, requests, successor, follow]);
  useEffect(() => {
    if (unseen) setMinimizedIds(null);
  }, [unseen]);
  // Resolve which agent/mission needs auth (falls back to generic copy if the
  // terminal's project tabs haven't been loaded, or this request predates terminalId).
  const agentLabel = useTabs((s) => (req?.terminalId ? findTerminal(s.byProject, req.terminalId)?.label : undefined));
  // Tagged with the requests it failed for, so a later link never shows a stale error. A failed
  // Dismiss all was about every link on the list then, so it shows on each of them.
  const [dismissFail, setDismissFail] = useState<{ ids: string[]; msg: string } | null>(null);
  // The callback paste field, per link. It lives here, not in the body, so a minimize (which
  // unmounts the body) keeps a half-typed address, its error and a running Forward.
  const [forms, setForms] = useState<Record<string, Form>>({});
  // The link whose Copy was just pressed (the button says Copied for a moment), and the sign-in
  // whose callback was just accepted (the banner says so for a moment, then closes).
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [sent, setSent] = useState<{ id: string; thread: boolean } | null>(null);
  useEffect(() => {
    if (!copiedId) return;
    const t = setTimeout(() => setCopiedId(null), COPIED_MS);
    return () => clearTimeout(t);
  }, [copiedId]);
  useEffect(() => {
    if (!sent) return;
    const t = setTimeout(() => setSent(null), SENT_MS);
    return () => clearTimeout(t);
  }, [sent]);
  const isMobile = useIsMobile();
  const textScale = useSettings((s) => s.textScale);
  const viewingId = useViewing((s) => s.id);
  const prevRef = useRef<HTMLButtonElement>(null);
  const nextRef = useRef<HTMLButtonElement>(null);
  const fieldRef = useRef<HTMLInputElement>(null);
  const mainRef = useRef<HTMLElement | null>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  // Set by goTo, applied after the render: the other arrow is still disabled until then.
  const focusAfter = useRef<'prev' | 'next' | null>(null);
  // Set when the user moves to another step: the button they pressed is gone after the render, so
  // focus goes to the new step's main control (or to the field, when they must paste by hand).
  const focusStep = useRef(false);
  // A new link starts at the top of the body: on a phone, the old link's scroll position
  // could leave the next URL above the visible area. Before the focus effect, so a focus
  // hand-off below can scroll its target into view after the reset.
  useEffect(() => {
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
  }, [req?.id]);
  useEffect(() => {
    const which = focusAfter.current;
    focusAfter.current = null;
    if (which) (which === 'prev' ? prevRef : nextRef).current?.focus();
    if (focusStep.current) {
      focusStep.current = false;
      (fieldRef.current?.dataset.manual ? fieldRef.current : mainRef.current)?.focus();
    }
  });
  // Drop the paste-field state of links that left, so a dismissed sign-in's half-typed
  // callback address does not stay in memory.
  useEffect(() => {
    // Same for dismiss marks: once a link has left (the selection effect above has already
    // read its mark in this commit), the mark has done its job.
    for (const id of [...dismissedHere.current]) if (!pending.some((r) => r.id === id)) dismissedHere.current.delete(id);
    setForms((f) => {
      const ids = Object.keys(f);
      const keep = ids.filter((id) => pending.some((r) => r.id === id));
      return keep.length === ids.length ? f : Object.fromEntries(keep.map((id) => [id, f[id]]));
    });
  }, [pending]);
  const frame: CSSProperties = isMobile
    ? { position: 'fixed', top: BELOW_HEADER, left: 8, right: 8, zIndex: 200 }
    : { position: 'fixed', top: 48, left: '50%', transform: 'translateX(-50%)', zIndex: 200, width: 620, maxWidth: '92vw' };
  const iconBtn: CSSProperties = isMobile ? { width: 'auto', height: 'auto', minWidth: 40, minHeight: 44 } : { width: 28, height: 32 };
  if (sent && (!req || req.id === sent.id)) {
    return (
      <div data-testid="auth-banner" role="status" style={{ ...frame, ...surface, display: 'flex', alignItems: 'center', padding: isMobile ? '6px 4px 6px 14px' : '10px 8px 10px 16px' }}>
        <span style={{ ...lead, color: 'var(--color-accent)' }}><CheckCircle size={22} weight="fill" /></span>
        <Title main="Sign-in sent" sub={sent.thread ? 'The thread continues' : 'You can close the sign-in page'} />
        <IconButton label="Close" icon={<X size={isMobile ? 18 : 15} weight="bold" />} onClick={() => setSent(null)} style={iconBtn} />
      </div>
    );
  }
  if (!req) return null;
  const minimized = minimizedIds !== null && !unseen;
  const dismissErr = dismissFail?.ids.includes(req.id) ? dismissFail.msg : null;
  const several = pending.length > 1;
  const form = forms[req.id] ?? EMPTY_FORM;
  const { cb, err, busy } = form;
  const patchForm = (id: string, p: Partial<Form>) => setForms((f) => ({ ...f, [id]: { ...(f[id] ?? EMPTY_FORM), ...p } }));
  // For a Forward's late answer: the link may have left (and its entry been pruned) meanwhile.
  const patchLive = (id: string, p: Partial<Form>) => setForms((f) => (f[id] ? { ...f, [id]: { ...f[id], ...p } } : f));
  const goTo = (i: number) => {
    const target = pending[i];
    if (!target) return;
    setAt({ id: target.id, index: i });
    setFollow(null); // The user chose a link; a late replacement must not pull them off it.
    // The arrow just pressed turns disabled at an end, and a disabled button drops focus to the
    // page. Hand it to the other arrow so the keyboard user stays in the pager.
    if (i === 0) focusAfter.current = 'next';
    else if (i === pending.length - 1) focusAfter.current = 'prev';
  };

  // Dismiss used to be `void api.dismissAllAuth()`: a failed call changed nothing on screen,
  // so the banner just looked stuck. Show the server's { error } text and let the user retry.
  // Failing from the pill expands the banner, since the message lives in the card.
  // One link on screen dismisses that link only: the bulk call would also clear a link that
  // reached the server after the user last looked. Dismiss all is for when the count is shown.
  const dismiss = async (all: boolean) => {
    const id = req.id;
    const ids = all ? pending.map((r) => r.id) : [id];
    const snap = minimizedIds;
    setDismissFail(null);
    try {
      if (all) {
        setFollow(null);
        await api.dismissAllAuth();
      }
      else {
        dismissedHere.current.add(id);
        // A replacement still awaited for an earlier link must not pull the user off the link
        // that takes this one's place.
        setFollow(null);
        await api.completeAuth(id);
      }
    } catch (e: any) {
      dismissedHere.current.delete(id);
      setDismissFail({ ids, msg: errText(e) });
      // Only expand the minimize that was current; a late rejection must not expand a newer one.
      setMinimizedIds((m) => (m === snap ? null : m));
    }
  };

  // On success the request leaves 'pending'; the banner says so for a moment and closes by itself.
  // On failure it stays, so say why (the route's { error } text) and keep the address for a retry.
  const submit = async (id: string, raw: string) => {
    if (!raw.trim() || forms[id]?.busy) return;
    const url = callbackAddress(raw);
    if (!url) { patchForm(id, { cb: raw.trim(), err: NOT_THE_ADDRESS }); return; }
    patchForm(id, { cb: raw.trim(), busy: true, err: null });
    try {
      await api.forwardAuthCallback(id, url);
      patchLive(id, { cb: '', busy: false });
      setSent({ id, thread: !!req.terminalId });
    } catch (e: any) {
      patchLive(id, { err: errText(e), busy: false });
    }
  };

  const goStep = (id: string, step: Step) => {
    focusStep.current = true;
    // An address that was refused goes with its error; kept without it, it would look ready to send.
    patchForm(id, { step, err: null, ...(err ? { cb: '' } : null) });
  };

  const copy = async (e: MouseEvent<HTMLButtonElement>) => {
    const id = req.id;
    const btn = e.currentTarget;
    try {
      await copyText(req.url);
      patchForm(id, { copied: true, err: null });
      setCopiedId(id);
    } catch {
      patchForm(id, { err: 'The browser did not allow the copy. Use Open instead.' });
    }
    // The http fallback selects a hidden text box, which leaves the focus on the page.
    if (document.activeElement === document.body) btn.focus();
  };

  const paste = async () => {
    const id = req.id;
    let text: string;
    try {
      text = await navigator.clipboard.readText();
    } catch {
      // Refused (or the user closed the phone's own Paste bubble): let them paste into the field.
      focusStep.current = true;
      patchForm(id, { manual: true, err: null });
      return;
    }
    // The link can close while the phone asks for permission. Its address must not be kept then.
    if (!useAuth.getState().requests.some((r) => r.id === id && isOutstanding(r))) return;
    if (!text.trim()) { patchForm(id, { err: 'There is no text to paste. Copy the page address first.' }); return; }
    // Show a wrong address in the field, but nothing else: a clipboard can hold a password.
    if (!callbackAddress(text)) { patchForm(id, { cb: looksLikeAddress(text) ? text.trim() : '', err: NOT_THE_ADDRESS }); return; }
    void submit(id, text);
  };

  // A plain link has no OAuth callback to relay back, so it has no second step.
  const signIn = isSignIn(req);
  const site = signIn ? signInSite(req.url) : null;
  const title = !signIn ? 'Link to open' : site ? `Sign in to ${site}` : 'Sign in to continue';
  const label = agentLabel ? `${title} — ${agentLabel}` : title;
  const thread = agentLabel && req.terminalId !== viewingId ? agentLabel : undefined;
  const Glyph = signIn ? Key : LinkSimple;
  const glyphColor = signIn ? 'var(--color-status-yellow)' : 'var(--color-text-secondary)';
  const sz = isMobile ? 18 : 15;

  if (minimized) {
    // A small pill so the user can keep working while the sign-in is pending. Tapping the
    // label opens the banner again on the same step; Dismiss stays one tap away.
    const dismissLabel = several ? 'Dismiss all' : 'Dismiss';
    return (
      <div data-testid="auth-banner" style={{ ...frame, ...(isMobile ? { left: 'auto' } : { left: 'auto', right: 16, transform: 'none', width: undefined }), ...surface, maxWidth: 'calc(100vw - 16px)', display: 'flex', alignItems: 'center', borderRadius: 'var(--radius-pill)', boxShadow: '0 8px 24px -8px var(--color-shadow-strong)' }}>
        <button type="button" onClick={() => setMinimizedIds(null)} aria-label={label} title={label}
          style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, minHeight: 44, padding: '0 4px 0 14px', background: 'none', border: 'none', color: 'var(--color-text-primary)', font: `600 ${fontVar(13.5)} var(--font-sans)`, cursor: 'pointer' }}>
          <Glyph size={17} color={glyphColor} style={{ flexShrink: 0 }} />
          <span style={oneLine}>
            {title}{several ? ` (${pending.length})` : ''}{thread && <span style={{ fontWeight: 400, color: 'var(--color-text-secondary)' }}> · {thread}</span>}
          </span>
        </button>
        <IconButton label={dismissLabel} icon={<X size={16} weight="bold" />} onClick={() => void dismiss(several)} style={{ width: 'auto', height: 'auto', minWidth: 44, minHeight: 44 }} />
      </div>
    );
  }

  // Only a browser on the daemon's own machine gets its callback by itself. A phone and a hosted
  // workspace never do, so they skip `finish`; a desktop goes through it and can still paste.
  const alwaysPaste = isMobile || isHosted() || usesPlainWording();
  let step: Step = !signIn ? 'start' : form.step ?? (req.status === 'opened' ? 'finish' : 'start');
  if (step === 'finish' && alwaysPaste) step = 'paste';
  const manual = form.manual || !canReadClipboard();
  // One row holds everything on a desktop, until a larger text size needs the second row too.
  const oneRow = !isMobile && textScale <= 1.1;

  const actBtn: CSSProperties = isMobile
    ? { height: 'auto', minHeight: 44, padding: '0 12px', fontSize: fontVar(14) }
    : { height: 'auto', minHeight: 32, padding: '0 12px' };
  const quiet: CSSProperties = { ...actBtn, color: 'var(--color-text-primary)' };
  const grow: CSSProperties | null = oneRow ? null : { flexGrow: 1 };
  const setMain = (el: HTMLElement | null) => { mainRef.current = el; };
  // A double click on Next must not press what takes its place (Done would drop the sign-in).
  const once = (fn: () => void) => (e: MouseEvent) => { if (e.detail <= 1) fn(); };

  // Every control has a key: React must not reuse the button under the finger for the next step's.
  let acts: ReactNode;
  if (step === 'start') {
    // Once the link is copied or opened, the next thing to do is Next.
    const moved = signIn && (!!form.copied || req.status === 'opened');
    const copied = copiedId === req.id;
    acts = (
      <>
        <Button key="copy" variant="ghost" size="md" onClick={(e) => void copy(e)} icon={copied ? <Check size={16} weight="bold" /> : <Copy size={16} />}
          style={{ ...quiet, ...(copied ? { color: 'var(--color-accent)' } : null) }}>
          <span aria-live="polite">{copied ? 'Copied' : 'Copy link'}</span>
        </Button>
        {/* A real anchor (not window.open) so a PWA opens the SYSTEM browser — Safari on iOS, the
            default browser on Mac — instead of an in-app browser. */}
        <a key="open" ref={moved ? undefined : setMain} href={req.url} target="_blank" rel="noopener noreferrer"
          className={`ui-btn ui-btn--${moved ? 'ghost' : 'primary'} ui-btn--md`}
          onClick={() => {
            const id = req.id;
            void api.markAuthOpened(id).catch(() => {});
            // After the browser has followed the link: this step takes the anchor off the page.
            if (signIn) setTimeout(() => goStep(id, 'finish'), 0);
          }}
          style={{ ...(moved ? quiet : actBtn), ...grow, textDecoration: 'none' }}>
          Open <ArrowUpRight size={15} weight="bold" aria-hidden="true" />
        </a>
        {signIn && (
          <Button key="next" ref={moved ? setMain : undefined} variant={moved ? 'primary' : 'ghost'} size="md" onClick={() => goStep(req.id, 'finish')}
            style={{ ...(moved ? { ...actBtn, ...grow } : quiet) }}>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>Next <CaretRight size={13} weight="bold" aria-hidden="true" /></span>
          </Button>
        )}
        {!signIn && req.status === 'opened' && <span key="opened" style={{ alignSelf: 'center', fontSize: fontVar(12.5), color: 'var(--color-text-secondary)' }}>Opened</span>}
      </>
    );
  } else if (step === 'finish') {
    acts = (
      <>
        <Button key="to-paste" variant="ghost" size="md" onClick={() => goStep(req.id, 'paste')} style={quiet}>Paste address</Button>
        <Button key="done" ref={setMain} variant="primary" size="md" onClick={once(() => void dismiss(false))} style={{ ...actBtn, ...grow }}>Done</Button>
      </>
    );
  } else {
    // The button pastes. It sends the field when there is no clipboard to read, or when the user typed
    // an address. After an error it pastes again: the clipboard still has the address, or a newer one.
    const sendsField = manual || (!!cb.trim() && !err);
    acts = (
      <>
        {/* Pasting IS the action: a phone user's only step is paste, so forward on paste.
            Keyed by link: when the sign-in on screen leaves while this field has focus, the next one
            must not inherit the focus, or a paste meant for the old one goes out under the new one's id. */}
        <input
          key={`field-${req.id}`} ref={fieldRef} data-manual={manual || undefined}
          value={cb}
          onChange={(e) => patchForm(req.id, { cb: e.target.value, err: null })}
          onPaste={(e) => { const t = e.clipboardData.getData('text'); if (t.trim()) { e.preventDefault(); void submit(req.id, t); } }}
          onKeyDown={(e) => { if (e.key === 'Enter') void submit(req.id, cb); }}
          aria-label="Page address" aria-invalid={err ? true : undefined}
          placeholder={usesPlainWording() ? 'Paste the address here' : 'localhost:…'}
          autoCapitalize="off" autoCorrect="off" spellCheck={false} inputMode="url" enterKeyHint="send"
          // 16px on a phone: anything smaller makes iOS zoom the page on focus.
          style={{ flex: '1 1 120px', minWidth: 0, height: isMobile ? 44 : 32, boxSizing: 'border-box', padding: '0 12px', background: 'var(--color-base)', border: `1px solid ${err ? 'var(--color-status-red)' : 'var(--color-border-hover)'}`, borderRadius: 'var(--radius-md)', color: 'var(--color-text-primary)', fontFamily: 'var(--font-mono)', fontWeight: 400, fontSize: isMobile ? fontVarInput(16) : fontVar(12.5) }}
        />
        {busy
          ? <Button key="send" variant="primary" size="md" disabled icon={<CircleNotch className="endless-spin" size={15} weight="bold" />} style={actBtn}>Sending</Button>
          : sendsField
            ? <Button key="send" variant="primary" size="md" disabled={!cb.trim()} onClick={() => void submit(req.id, cb)} style={actBtn}>Continue</Button>
            : <Button key="paste" ref={setMain} variant="primary" size="md" icon={<ClipboardText size={16} weight="bold" />} onClick={once(() => void paste())} style={actBtn}>Paste</Button>}
      </>
    );
  }

  const titleBlock = step === 'start'
    ? <Title main={title} thread={thread} host={hostOf(req.url)} />
    : step === 'finish'
      ? <Title main="Finish in your browser" sub={pageOnThisMachine() ? 'The sign-in returns to the thread automatically' : 'If the last page does not load, paste its address'} wrap={!oneRow} />
      : <Title main="Paste the page address" sub={manual && isMobile ? 'Hold the field, then tap Paste' : 'From the page that does not load'} width={oneRow ? 200 : undefined} wrap={!oneRow} />;
  const back = step === 'paste' && !alwaysPaste ? 'finish' : 'start';
  const alert = dismissErr ?? err;

  return (
    <div data-testid="auth-banner" role="region" aria-label={label}
      style={{ ...frame, ...surface, display: 'flex', flexDirection: 'column', overflowX: 'hidden',
        // Leave the tab bar and some thread visible: the body scrolls, the header row does not.
        maxHeight: isMobile ? 'calc(100dvh - 50px - env(safe-area-inset-top) - 150px)' : undefined }}>
      <div style={{ display: 'flex', alignItems: 'center', flexShrink: 0, gap: oneRow ? 8 : 0, minHeight: oneRow ? 56 : 52, padding: isMobile ? '4px 4px 0 14px' : oneRow ? '0 8px 0 16px' : '8px 8px 0 16px' }}>
        {step === 'start'
          ? <span style={{ ...lead, ...(oneRow ? { marginRight: 2 } : null), color: glyphColor }}><Glyph size={20} /></span>
          : <IconButton key="back" label="Back" icon={<CaretLeft size={isMobile ? 20 : 17} weight="bold" />} onClick={() => goStep(req.id, back)}
              style={{ ...(isMobile ? { width: 36, height: 44, margin: '0 6px 0 -10px' } : { width: 30, height: 32, margin: oneRow ? '0 0 0 -8px' : '0 6px 0 -8px' }), color: 'var(--color-text-primary)' }} />}
        {titleBlock}
        {oneRow && acts}
        <div style={{ display: 'flex', flexShrink: 0 }}>
          <IconButton label="Minimize" icon={<Minus size={sz} weight="bold" />} onClick={() => setMinimizedIds(pending.map((r) => r.id))} style={iconBtn} />
          {/* With several links this closes the one on screen; Dismiss all is in the row with the count. */}
          <IconButton label={several ? 'Dismiss this link' : 'Dismiss'} icon={<X size={sz} weight="bold" />} onClick={() => void dismiss(false)} style={iconBtn} />
        </div>
      </div>
      <div ref={bodyRef} data-testid="auth-banner-body" style={{ minHeight: 0, overflowY: 'auto', overflowX: 'hidden', WebkitOverflowScrolling: 'touch', overscrollBehavior: 'contain', padding: oneRow ? (alert ? '0 16px 12px' : 0) : '4px 12px 12px' }}>
        {!oneRow && <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>{acts}</div>}
        {alert && <div role="alert" style={{ marginTop: oneRow ? 0 : 8, padding: oneRow ? 0 : '0 2px', font: `400 ${fontVar(13)}/1.45 var(--font-sans)`, color: 'var(--color-status-red)', overflowWrap: 'anywhere' }}>{alert}</div>}
      </div>
      {several && (
        // Outside the scrolling body, so the pager stays put on a phone.
        <div style={{ display: 'flex', alignItems: 'center', flexShrink: 0, borderTop: '1px solid var(--color-border)', padding: isMobile ? '0 4px' : '2px 8px' }}>
          <IconButton ref={prevRef} label="Previous link" icon={<CaretLeft size={sz - 2} weight="bold" />} disabled={index === 0} onClick={() => goTo(index - 1)} style={iconBtn} />
          <span aria-live="polite" style={{ font: `500 ${fontVar(12.5)} var(--font-sans)`, fontVariantNumeric: 'tabular-nums', color: 'var(--color-text-secondary)' }}>{index + 1} of {pending.length}</span>
          <IconButton ref={nextRef} label="Next link" icon={<CaretRight size={sz - 2} weight="bold" />} disabled={index === pending.length - 1} onClick={() => goTo(index + 1)} style={iconBtn} />
          <button type="button" onClick={() => void dismiss(true)} style={{ marginLeft: 'auto', minHeight: isMobile ? 44 : 32, padding: '0 10px', background: 'none', border: 'none', color: 'var(--color-text-secondary)', fontSize: fontVar(13), cursor: 'pointer' }}>Dismiss all</button>
        </div>
      )}
    </div>
  );
}
