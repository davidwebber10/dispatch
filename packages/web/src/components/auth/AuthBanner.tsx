import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../api/client';
import { useAuth } from '../../stores/auth';
import { useTabs, findTerminal } from '../../stores/tabs';
import { useIsMobile } from '../../hooks/useIsMobile';
import { usesPlainWording } from '../../lib/hostContext';
import type { AuthRequest } from '../../api/types';
import { fontVar, fontVarInput } from '../../lib/fontSize';
import { PHONE_HEADER_H } from '../layout/headerButton';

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

interface Form { cb: string; err: string | null; busy: boolean }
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

const primary: React.CSSProperties = { height: 30, padding: '0 14px', background: 'var(--color-accent)', border: 'none', borderRadius: 'var(--radius-sm)', color: 'var(--color-on-accent)', fontWeight: 600, fontSize: fontVar(12), cursor: 'pointer' };
const ghost: React.CSSProperties = { height: 28, padding: '0 12px', background: 'var(--color-elevated)', border: '1px solid var(--color-border-strong)', borderRadius: 'var(--radius-sm)', color: 'var(--color-text-secondary)', fontSize: fontVar(12), cursor: 'pointer' };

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
  const isMobile = useIsMobile();
  const prevRef = useRef<HTMLButtonElement>(null);
  const nextRef = useRef<HTMLButtonElement>(null);
  const openRef = useRef<HTMLAnchorElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  // Set by goTo, applied after the render: the other arrow is still disabled until then.
  const focusAfter = useRef<'prev' | 'next' | null>(null);
  // The link a per-link Dismiss was pressed for. When it leaves and the last link has no
  // per-link Dismiss of its own, focus would drop to the page: give it to Open instead.
  const focusOpenWhenGone = useRef<string | null>(null);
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
    const gone = focusOpenWhenGone.current;
    if (gone && !pending.some((r) => r.id === gone)) {
      focusOpenWhenGone.current = null;
      const active = document.activeElement;
      if (!active || active === document.body) openRef.current?.focus();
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
  if (!req) return null;
  const minimized = minimizedIds !== null && !unseen;
  const dismissErr = dismissFail?.ids.includes(req.id) ? dismissFail.msg : null;
  const several = pending.length > 1;
  const form = forms[req.id] ?? EMPTY_FORM;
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
        if (several) focusOpenWhenGone.current = id;
        dismissedHere.current.add(id);
        // A replacement still awaited for an earlier link must not pull the user off the link
        // that takes this one's place.
        setFollow(null);
        await api.completeAuth(id);
      }
    } catch (e: any) {
      // The link stays, so its focus hand-off must not fire later if it closes some other way.
      if (focusOpenWhenGone.current === id) focusOpenWhenGone.current = null;
      dismissedHere.current.delete(id);
      setDismissFail({ ids, msg: errText(e) });
      // Only expand the minimize that was current; a late rejection must not expand a newer one.
      setMinimizedIds((m) => (m === snap ? null : m));
    }
  };

  // On success the request leaves 'pending' and the banner closes by itself. On failure it
  // stays, so say why (the route's { error } text) instead of the old silent `void` drop.
  const submit = async (id: string, raw: string) => {
    // Safari's address bar copies `localhost:39461/…` without its scheme. The daemon adds it
    // too, but doing it here works against a daemon that predates that fix.
    const trimmed = raw.trim();
    if (!trimmed || forms[id]?.busy) return;
    const url = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
    patchForm(id, { busy: true, err: null });
    try {
      await api.forwardAuthCallback(id, url);
      patchLive(id, { cb: '', busy: false });
    } catch (e: any) {
      patchLive(id, { err: errText(e), busy: false });
    }
  };

  // A plain link has no OAuth callback to relay back, so the paste field would only confuse.
  const signIn = isSignIn(req);
  const title = signIn ? (usesPlainWording() ? 'Sign in to continue' : 'Authentication required') : 'Link to open';

  // The phone header is calc(PHONE_HEADER_H + env(safe-area-inset-top)) tall, so on a phone the card
  // starts under it (header and tab bar stay tappable) and spans the width instead of
  // floating centred at top:48 over the nav. Desktop keeps its centred overlay.
  const belowHeader = `calc(${PHONE_HEADER_H} + env(safe-area-inset-top) + 6px)`;
  const tap = isMobile ? 44 : undefined;
  const tapBtn = (b: React.CSSProperties): React.CSSProperties => (tap ? { ...b, height: 'auto', minHeight: tap, minWidth: tap } : b);
  const label = agentLabel ? `${title} — ${agentLabel}` : title;
  const frame: React.CSSProperties = isMobile
    ? { position: 'fixed', top: belowHeader, left: 8, right: 8, zIndex: 200 }
    : { position: 'fixed', top: 48, left: '50%', transform: 'translateX(-50%)', zIndex: 200, width: 560, maxWidth: '92vw' };
  const dismissLabel = several ? 'Dismiss all' : 'Dismiss';
  const navBtn = (disabled: boolean): React.CSSProperties => ({ ...tapBtn(ghost), flexShrink: 0, ...(disabled ? { opacity: 0.45, cursor: 'default' } : null) });

  if (minimized) {
    // A small pill so the user can keep working while the sign-in is pending. Tapping the
    // label opens the card again; Dismiss stays one tap away.
    return (
      <div data-testid="auth-banner" style={{ ...frame, ...(isMobile ? { left: 'auto' } : { left: 'auto', right: 16, transform: 'none' }), maxWidth: 'calc(100vw - 16px)', boxSizing: 'border-box', display: 'flex', alignItems: 'center', gap: 4, background: 'var(--color-elevated)', border: '1px solid color-mix(in srgb, var(--color-status-yellow) 45%, var(--color-border))', borderRadius: 'var(--radius-2xl)', padding: 2, boxShadow: '0 8px 24px -8px var(--color-shadow-strong)' }}>
        <button
          onClick={() => setMinimizedIds(null)}
          aria-label={`${signIn ? 'Sign-in pending' : 'Link to open'}${agentLabel ? ` — ${agentLabel}` : ''}`}
          style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, minHeight: 44, padding: '0 10px 0 12px', background: 'none', border: 'none', color: 'var(--color-text-primary)', fontSize: fontVar(12), fontWeight: 600, cursor: 'pointer' }}
        >
          <span>{signIn ? '🔑' : '🔗'}</span>
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {signIn ? 'Sign-in pending' : 'Link to open'}{agentLabel ? ` — ${agentLabel}` : ''}{several ? ` (${pending.length})` : ''}
          </span>
        </button>
        <button onClick={() => void dismiss(several)} aria-label={dismissLabel} style={{ ...tapBtn(ghost), minHeight: 44, minWidth: 44, borderRadius: 'var(--radius-2xl)', flexShrink: 0 }}>✕</button>
      </div>
    );
  }

  return (
    <div
      data-testid="auth-banner"
      style={{
        ...frame,
        boxSizing: 'border-box', display: 'flex', flexDirection: 'column', overflowX: 'hidden',
        // Leave the tab bar and some thread visible: the body scrolls, the buttons do not.
        maxHeight: isMobile ? 'calc(100dvh - 50px - env(safe-area-inset-top) - 150px)' : undefined,
        background: 'var(--color-elevated)', border: '1px solid color-mix(in srgb, var(--color-status-yellow) 45%, var(--color-border))', borderRadius: 'var(--radius-lg)', padding: 14, boxShadow: '0 20px 60px -20px var(--color-shadow-strong)',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
        <span style={{ color: 'var(--color-status-yellow)' }}>{signIn ? '🔑' : '🔗'}</span>
        <span style={{ fontWeight: 600, fontSize: fontVar(13), minWidth: 0, overflowWrap: 'anywhere' }}>{label}</span>
        <button onClick={() => setMinimizedIds(pending.map((r) => r.id))} aria-label="Minimize" title="Minimize" style={{ marginLeft: 'auto', flexShrink: 0, ...tapBtn(ghost) }}>
          –
        </button>
        {/* Dismiss all clears the whole queue: a burst used to cost one tap each, with the
            next appearing the instant you cleared the last. Each link has its own Dismiss below. */}
        <button onClick={() => void dismiss(several)} style={{ flexShrink: 0, ...tapBtn(ghost) }}>
          {dismissLabel}
        </button>
      </div>
      {several && (
        // Outside the scrolling body, so the pager stays put on a phone.
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 8, flexShrink: 0 }}>
          <button ref={prevRef} onClick={() => goTo(index - 1)} disabled={index === 0} aria-label="Previous link" title="Previous link" style={navBtn(index === 0)}>‹</button>
          <span aria-live="polite" style={{ font: `500 ${fontVar(11)} var(--font-mono)`, color: 'var(--color-text-tertiary)' }}>{index + 1} of {pending.length}</span>
          <button ref={nextRef} onClick={() => goTo(index + 1)} disabled={index === pending.length - 1} aria-label="Next link" title="Next link" style={navBtn(index === pending.length - 1)}>›</button>
        </div>
      )}
      {dismissErr && <div role="alert" style={{ marginTop: 6, fontSize: fontVar(11), color: 'var(--color-status-red)', overflowWrap: 'anywhere' }}>{dismissErr}</div>}
      {/* Not keyed by link: the per-link Dismiss stays the same element when the next link
          slides in, so keyboard focus survives a dismissal. The paste field is per link. */}
      <RequestBody
        req={req} signIn={signIn} isMobile={isMobile} tap={tap} tapBtn={tapBtn} form={form} openRef={openRef} bodyRef={bodyRef}
        onCb={(cb) => patchForm(req.id, { cb })}
        onSubmit={(raw) => void submit(req.id, raw)}
        onDismiss={several ? () => void dismiss(false) : undefined}
      />
    </div>
  );
}

function RequestBody({ req, signIn, isMobile, tap, tapBtn, form, openRef, bodyRef, onCb, onSubmit, onDismiss }: {
  req: AuthRequest;
  signIn: boolean;
  isMobile: boolean;
  tap: number | undefined;
  tapBtn: (b: React.CSSProperties) => React.CSSProperties;
  form: Form;
  openRef: React.RefObject<HTMLAnchorElement>;
  bodyRef: React.RefObject<HTMLDivElement>;
  onCb: (cb: string) => void;
  onSubmit: (raw: string) => void;
  /** Set only when several links are queued; a lone link has the header's Dismiss. */
  onDismiss?: () => void;
}) {
  const { cb, busy, err } = form;
  return (
    <div ref={bodyRef} data-testid="auth-banner-body" style={{ minHeight: 0, overflowY: 'auto', overflowX: 'hidden', WebkitOverflowScrolling: 'touch', overscrollBehavior: 'contain' }}>
      <div data-testid="auth-banner-url" style={{ font: `400 ${fontVar(11)} var(--font-mono)`, color: 'var(--color-text-secondary)', margin: '8px 0', wordBreak: 'break-all', overflowWrap: 'anywhere' }}>{req.url}</div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        {/* A real anchor (not window.open) so a PWA opens the SYSTEM browser — Safari
            on iOS, the default browser on Mac — instead of an in-app browser. On the
            daemon's own device the localhost OAuth callback then returns automatically. */}
        <a
          ref={openRef}
          href={req.url}
          target="_blank"
          rel="noopener noreferrer"
          onClick={() => { void api.markAuthOpened(req.id).catch(() => {}); }}
          style={{ ...primary, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', textDecoration: 'none', lineHeight: '30px', ...(tap ? { height: 'auto', minHeight: tap } : null) }}
        >
          Open in browser ↗
        </a>
        {onDismiss && (
          <button onClick={onDismiss} aria-label="Dismiss this link" style={tapBtn(ghost)}>Dismiss</button>
        )}
        {req.status === 'opened' && <span style={{ fontSize: fontVar(11), color: 'var(--color-text-tertiary)' }}>Opened</span>}
      </div>
      {signIn && (
        <>
          <div style={{ marginTop: 10, fontSize: fontVar(11), color: 'var(--color-text-tertiary)' }}>{usesPlainWording()
            ? 'After you sign in, your browser shows a page that may not load. Copy the address of that page and paste it here:'
            : <>On this Mac it returns automatically. From another device (e.g. iPhone), copy the <code>localhost</code> URL Safari lands on and paste it here:</>}</div>
          <div style={{ display: 'flex', gap: 8, marginTop: 6 }}>
            {/* Pasting IS the action: a phone user's only step is paste, so forward on paste
                rather than making them find and tap Forward as well. */}
            {/* Keyed by link: when the sign-in on screen leaves while this field has focus, the
                next one must not inherit the focus, or a paste meant for the old one would be
                forwarded under the new one's id. */}
            <input
              key={req.id}
              value={cb}
              onChange={(e) => onCb(e.target.value)}
              onPaste={(e) => { const t = e.clipboardData.getData('text'); if (t.trim()) { e.preventDefault(); onCb(t.trim()); onSubmit(t); } }}
              onKeyDown={(e) => { if (e.key === 'Enter') onSubmit(cb); }}
              placeholder={usesPlainWording() ? 'Paste the address here' : 'http://localhost:…/callback?code=…'}
              autoCapitalize="off" autoCorrect="off" spellCheck={false} inputMode="url"
              // 16px on a phone: anything smaller makes iOS zoom the page on focus.
              style={{ flex: 1, minWidth: 0, height: tap ?? 30, padding: '0 10px', background: 'var(--color-elevated)', border: '1px solid var(--color-border-strong)', borderRadius: 'var(--radius-sm)', color: 'var(--color-text-primary)', fontFamily: 'var(--font-mono)', fontWeight: 400, fontSize: isMobile ? fontVarInput(16) : fontVar(11) }}
            />
            <button onClick={() => onSubmit(cb)} disabled={busy} style={{ flexShrink: 0, ...tapBtn(ghost) }}>{busy ? 'Forwarding…' : 'Forward'}</button>
          </div>
          {err && <div role="alert" style={{ marginTop: 6, fontSize: fontVar(11), color: 'var(--color-status-red)', overflowWrap: 'anywhere' }}>{err}</div>}
        </>
      )}
    </div>
  );
}
