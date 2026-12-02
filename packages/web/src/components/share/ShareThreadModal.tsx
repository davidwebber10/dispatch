import { useEffect, useRef, useState } from 'react';
import { Check, Copy, Eye, LinkSimple, Password, Users, Timer, Warning, ChatCircleText, Plus } from '@phosphor-icons/react';
import type { Terminal } from '../../api/types';
import { shareApi, shareErrorCode, shareErrorText, turnRuns, type ShareApproval, type ShareInfo, type ShareMode, type ShareServerSettings, type ThreadShares } from '../../api/share';
import { NO_SHARES, useShares } from '../../stores/shares';
import { useHint } from '../../stores/hint';
import { useNavigation } from '../../stores/navigation';
import { useIsMobile } from '../../hooks/useIsMobile';
import { copyText } from '../../lib/clipboard';
import { fontVar } from '../../lib/fontSize';
import {
  APPROVAL_LOCKED, DEFAULT_SHARE_MINUTES, DEFAULT_SHARE_TOOLS, FOREVER_WARNING, HIDE_SECRETS_HINT, HISTORY_HINT, HISTORY_OFF_HINT, INTERACT_NEEDS_CLAUDE, INTERACT_NEEDS_END,
  INTERACT_WARNING, PIN_HINT, SHARE_DURATIONS, durationFromValue, durationValue, formatSharePin, needsAsk, shareLinkAndPin, timeLeft, toolsSummary, withoutDanger,
} from '../../lib/shareTools';
import { Toggle } from '../settings/ui';
import { Modal } from '../common/Modal';
import { ConfirmModal } from '../common/ConfirmModal';
import { Select } from '../common/Select';
import { Button, IconButton } from '../ui';
import { ShareToolChecks } from './ShareToolChecks';
import { ApprovalPolicy, DEFAULT_APPROVAL } from './ApprovalPolicy';

/** How often the open dialog reads the share again, besides the `share:changed` events. */
export const SHARE_POLL_MS = 5000;

/** A new share can be Interact only on a Claude Code thread (the only harness with a tool gate). */
export const interactAllowedFor = (tab: Pick<Terminal, 'type'>): boolean => tab.type === 'claude-code';

const label: React.CSSProperties = { font: `500 ${fontVar(10)} var(--font-mono)`, letterSpacing: '1.2px', textTransform: 'uppercase', color: 'var(--color-text-tertiary)' };
const body: React.CSSProperties = { fontSize: fontVar(13), lineHeight: 1.5, color: 'var(--color-text-secondary)' };
const card: React.CSSProperties = { border: '1px solid var(--color-border)', borderRadius: 'var(--radius-md)', background: 'var(--color-pane)', padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: 10 };
const mono: React.CSSProperties = { font: `400 ${fontVar(12.5)} var(--font-mono)`, color: 'var(--color-text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0, flex: 1 };

/** The two links of a thread (owner decision 2026-12-01): one per mode, each with its own URL and PIN. */
export const MODE_TITLE: Record<ShareMode, string> = { view: 'View only', interact: 'Interact' };
const MODE_HINT: Record<ShareMode, string> = {
  view: 'People with this link watch the thread. They cannot send messages.',
  interact: 'People with this link can also send messages. You choose the check and the tools.',
};
const otherMode = (m: ShareMode): ShareMode => (m === 'view' ? 'interact' : 'view');
const APPROVAL_LABEL: Record<ShareApproval, string> = { ask: 'Ask me every time', filter: 'AI filter', allow: 'Always allow' };
/** The durations; Forever only in the View only link (security review: an Interact link needs an end time). */
const durationOptions = (mode: ShareMode) => SHARE_DURATIONS.filter((d) => d.minutes !== null || mode === 'view').map((d) => ({ value: durationValue(d.minutes), label: d.label }));
/** The MCP servers the thread was started with (Thread details lists the same), for one box each. */
const mcpServersOf = (tab: Terminal): string[] => {
  const list = (tab.config as { toolsAvailable?: unknown } | undefined)?.toolsAvailable;
  return Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : [];
};
const hintLine: React.CSSProperties = { fontSize: fontVar(12), color: 'var(--color-text-tertiary)' };

function Field({ title, children }: { title: string; children: React.ReactNode }) {
  return <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}><span style={label}>{title}</span>{children}</div>;
}

const noteBox: React.CSSProperties = { display: 'flex', alignItems: 'flex-start', gap: 8, padding: '8px 10px', borderRadius: 'var(--radius-md)', border: '1px solid color-mix(in srgb, var(--color-status-yellow) 45%, transparent)', background: 'color-mix(in srgb, var(--color-status-yellow) 10%, transparent)', fontSize: fontVar(12.5), lineHeight: 1.45, color: 'var(--color-text-primary)' };

/** The Interact section's plain warning (second review, H3). */
function InteractWarning() {
  return (
    <div role="note" style={noteBox}>
      <Warning size={15} weight="bold" color="var(--color-status-yellow)" style={{ flexShrink: 0, marginTop: 1 }} />
      <span data-testid="share-interact-warning">{INTERACT_WARNING}</span>
    </div>
  );
}

function ForeverWarning() {
  return (
    <div role="note" data-testid="share-forever-warning" style={{ display: 'flex', alignItems: 'flex-start', gap: 8, padding: '8px 10px', borderRadius: 'var(--radius-md)', border: '1px solid color-mix(in srgb, var(--color-status-yellow) 45%, transparent)', background: 'color-mix(in srgb, var(--color-status-yellow) 10%, transparent)', fontSize: fontVar(12.5), lineHeight: 1.45, color: 'var(--color-text-primary)' }}>
      <Warning size={15} weight="bold" color="var(--color-status-yellow)" style={{ flexShrink: 0, marginTop: 1 }} />
      <span>{FOREVER_WARNING}</span>
    </div>
  );
}

/**
 * The policy, the tools and their rule (second review, M6): a full-control tool (Fetch web pages,
 * Edit, Run, an MCP server) needs "Ask me every time". A tick on one sets that policy, and the other
 * choices stay off while one is ticked. An older share with another policy loses those tools here.
 */
function useApprovalAndTools(initialApproval: ShareApproval, initialTools: string[]) {
  const [approval, setApprovalRaw] = useState<ShareApproval>(initialApproval);
  const [tools, setToolsRaw] = useState<string[]>(initialApproval === 'ask' ? initialTools : withoutDanger(initialTools));
  const [allowConfirmed, setAllowConfirmed] = useState(false);
  const setApproval = (a: ShareApproval) => { setApprovalRaw(a); setAllowConfirmed(false); if (a !== 'ask') setToolsRaw((t) => withoutDanger(t)); };
  const setTools = (t: string[]) => { setToolsRaw(t); if (needsAsk(t)) { setApprovalRaw('ask'); setAllowConfirmed(false); } };
  return { approval, setApproval, tools, setTools, allowConfirmed, setAllowConfirmed };
}

function InteractFields({ tab, approval, setApproval, tools, setTools, allowConfirmed, setAllowConfirmed, confirm }: {
  tab: Terminal; approval: ShareApproval; setApproval: (a: ShareApproval) => void; tools: string[]; setTools: (t: string[]) => void;
  allowConfirmed: boolean; setAllowConfirmed: (on: boolean) => void; confirm: boolean;
}) {
  return (
    <>
      <Field title="Viewer messages">
        <ApprovalPolicy value={approval} onChange={setApproval} confirm={confirm} confirmed={allowConfirmed} onConfirmed={setAllowConfirmed}
          lockedReason={needsAsk(tools) ? APPROVAL_LOCKED : null} />
      </Field>
      <Field title="Tools">
        <ShareToolChecks value={tools} onChange={setTools} approval={approval} mcpServers={mcpServersOf(tab)} />
      </Field>
    </>
  );
}

function DurationField({ title, mode, minutes, setMinutes, aria, children }: { title: string; mode: ShareMode; minutes: number | null; setMinutes: (m: number | null) => void; aria: string; children?: React.ReactNode }) {
  return (
    <Field title={title}>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <Select ariaLabel={aria} value={durationValue(minutes)} onChange={(v) => setMinutes(durationFromValue(v))} options={durationOptions(mode)} style={{ width: 180 }} />
        {children}
      </div>
      {mode === 'interact' && <span data-testid="share-needs-end" style={hintLine}>{INTERACT_NEEDS_END}</span>}
      {minutes === null && mode === 'view' && <ForeverWarning />}
    </Field>
  );
}

/**
 * The Hide secrets switch (owner decision 2026-12-01): on, the secret values Dispatch knows are masked for
 * the viewers. Dispatch's own keys and the PINs are masked always, so the switch does not offer them.
 */
function HideSecretsField({ on, onToggle, disabled }: { on: boolean; onToggle: () => void; disabled?: boolean }) {
  return (
    <Field title="Secrets">
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
        <span style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
          <span style={{ fontSize: fontVar(13), color: 'var(--color-text-primary)' }}>Hide secrets</span>
          <span style={hintLine}>{HIDE_SECRETS_HINT}</span>
        </span>
        <Toggle on={on} label="Hide secrets" disabled={disabled} onClick={onToggle} />
      </div>
    </Field>
  );
}

/** Copies a text, and shows a check mark on the button for a moment after it worked. */
function useCopied(): [boolean, (text: string, hint: string) => Promise<void>] {
  const [done, setDone] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  const copy = async (text: string, hint: string) => {
    try {
      await copyText(text);
      useHint.getState().show(hint);
      setDone(true);
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => setDone(false), 1500);
    } catch { useHint.getState().show('Could not copy'); }
  };
  return [done, copy];
}

const copyIcon = (done: boolean) => (done
  ? <Check size={14} weight="bold" data-testid="share-copied-check" style={{ color: 'var(--color-status-green)' }} />
  : <Copy size={14} />);

function CopyRow({ icon, title, value, copyLabel, copied }: { icon: React.ReactNode; title: string; value: string; copyLabel: string; copied: string }) {
  const [done, doCopy] = useCopied();
  const copy = () => doCopy(value, copied);
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
      <span aria-hidden style={{ color: 'var(--color-text-tertiary)', display: 'flex', flexShrink: 0 }}>{icon}</span>
      <span style={{ ...label, width: 36, flexShrink: 0 }}>{title}</span>
      <span data-testid={`share-${title.toLowerCase()}`} style={mono} title={value}>{value}</span>
      <IconButton size="sm" label={copyLabel} icon={copyIcon(done)} onClick={() => void copy()} />
    </div>
  );
}

const errorText = shareErrorText;
const errorLine: React.CSSProperties = { fontSize: fontVar(12.5), color: 'var(--color-status-red)' };

function ActiveLink({ tab, share, otherLive }: { tab: Terminal; share: ShareInfo; otherLive: boolean }) {
  const mode = share.mode;
  const [now, setNow] = useState(() => Date.now());
  const shareApproval = share.approval ?? DEFAULT_APPROVAL;
  const p = useApprovalAndTools(shareApproval, share.tools);
  const [minutes, setMinutes] = useState<number | null>(DEFAULT_SHARE_MINUTES);
  const [changing, setChanging] = useState(false);
  const [busy, setBusy] = useState<'save' | 'extend' | 'stop' | 'brake' | 'mask' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmStop, setConfirmStop] = useState(false);
  useEffect(() => {
    if (share.expiresAt === null) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [share.expiresAt]);

  const dirty = mode === 'interact' && (p.tools.join() !== share.tools.join() || p.approval !== shareApproval);
  // Switching a live link to Always allow needs the same "I understand" as a new one.
  const needsConfirm = mode === 'interact' && p.approval === 'allow' && shareApproval !== 'allow' && !p.allowConfirmed;
  const run = async (kind: 'save' | 'extend' | 'stop' | 'mask', fn: () => Promise<ShareInfo | null>) => {
    setBusy(kind); setError(null);
    try { useShares.getState().put(tab.id, mode, await fn()); }
    catch (e) {
      setError(errorText(e));
      // The link ended elsewhere (expired, PIN abuse, another tab): show what is live now.
      const code = shareErrorCode(e);
      if (code === 'no_share' || code === 'share_gone') void useShares.getState().loadThread(tab.id);
    }
    finally { setBusy(null); }
  };
  // The mode never goes in a PATCH: a link keeps the mode it was made with.
  const save = () => run('save', () => shareApi.changeThreadShare(tab.id, mode, { tools: p.tools, approval: p.approval }));
  const maskSecrets = share.maskSecrets !== false;
  const toggleMask = () => run('mask', () => shareApi.changeThreadShare(tab.id, mode, { maskSecrets: !maskSecrets }));
  const extend = () => run('extend', () => shareApi.changeThreadShare(tab.id, mode, { minutes }));
  const stop = () => { setConfirmStop(false); void run('stop', async () => { await shareApi.stopThreadShare(tab.id, mode); return null; }); };
  const [bothDone, doCopyBoth] = useCopied();
  const copyBoth = () => doCopyBoth(shareLinkAndPin(share.url, share.pin), 'Link and PIN copied');
  const brake = async () => {
    setBusy('brake'); setError(null);
    try { await shareApi.stopViewerTurn(tab.id); void useShares.getState().loadThread(tab.id); }
    catch (e) { setError(errorText(e)); }
    finally { setBusy(null); }
  };
  const title = MODE_TITLE[mode];

  return (
    <div data-testid="share-active" data-mode={mode} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div style={card}>
        <CopyRow icon={<LinkSimple size={15} />} title="Link" value={share.url} copyLabel="Copy link" copied="Link copied" />
        <CopyRow icon={<Password size={15} />} title="PIN" value={formatSharePin(share.pin)} copyLabel="Copy PIN" copied="PIN copied" />
        <span data-testid="share-pin-hint" style={{ ...hintLine, paddingLeft: 67 }}>{PIN_HINT}</span>
        <div>
          <Button variant="ghost" size="sm" icon={copyIcon(bothDone)} onClick={() => void copyBoth()}>Copy link and PIN</Button>
        </div>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: fontVar(13), color: 'var(--color-text-primary)' }}>
        <span data-testid="share-status" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <span aria-hidden style={{ width: 7, height: 7, borderRadius: '50%', background: share.hostOnline ? 'var(--color-accent)' : 'var(--color-status-red)' }} />
          {share.hostOnline ? 'Connected to the share server' : 'Offline: not connected to the share server'}
        </span>
        {mode === 'interact' && (
          <span data-testid="share-summary" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <ChatCircleText size={14} /> {`${APPROVAL_LABEL[shareApproval]} · ${toolsSummary(share.tools)}`}
          </span>
        )}
        <span data-testid="share-history" style={{ display: 'inline-flex', alignItems: 'center', gap: 6, color: 'var(--color-text-secondary)' }}>
          {share.history ? 'Viewers also see the earlier messages' : 'Viewers see only what happens after sharing started'}
        </span>
        <span data-testid="share-time-left" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <Timer size={14} /> {timeLeft(share.expiresAt, now)}
        </span>
        <span data-testid="share-viewers" style={{ display: 'inline-flex', alignItems: 'flex-start', gap: 6 }}>
          <Users size={14} style={{ marginTop: 2, flexShrink: 0 }} />
          {share.viewers.length === 0 ? 'No one has joined yet' : `Watching: ${share.viewers.map((v) => v.name).join(', ')}`}
        </span>
      </div>

      <HideSecretsField on={maskSecrets} disabled={busy !== null} onToggle={() => void toggleMask()} />

      {mode === 'interact' && turnRuns(share) && share.viewerTurn && (
        <div data-testid="share-viewer-turn" style={{ ...card, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap' }}>
          <span style={{ fontSize: fontVar(13) }}>{share.viewerTurn.name}'s message is running.</span>
          <Button variant="danger" size="sm" loading={busy === 'brake'} disabled={busy !== null} onClick={() => void brake()}>Stop the viewer's turn</Button>
        </div>
      )}

      {changing && (
        <div data-testid="share-change" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          {mode === 'interact' && <InteractFields tab={tab} {...p} confirm={shareApproval !== 'allow'} />}
          {dirty && (
            <div><Button variant="primary" size="sm" loading={busy === 'save'} disabled={busy !== null || needsConfirm} onClick={() => void save()}>Save changes</Button></div>
          )}
          <DurationField title="Extend" aria="New duration" mode={mode} minutes={minutes} setMinutes={setMinutes}>
            <Button variant="ghost" size="sm" loading={busy === 'extend'} disabled={busy !== null} onClick={() => void extend()}>Extend</Button>
          </DurationField>
          <span style={{ ...hintLine, marginTop: -8 }}>Extend sets the end time again, counted from now.</span>
        </div>
      )}

      {error && <span role="alert" style={errorLine}>{error}</span>}

      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
        <Button variant="ghost" size="sm" aria-expanded={changing} onClick={() => setChanging((c) => !c)}>{changing ? 'Done' : 'Change'}</Button>
        <Button variant="danger" size="sm" loading={busy === 'stop'} disabled={busy !== null} onClick={() => setConfirmStop(true)}>End link</Button>
      </div>
      <ConfirmModal open={confirmStop} title={`End the ${title} link?`} danger confirmLabel="End link"
        message={`This link stops working at once and its viewers are disconnected.${otherLive ? ` The ${MODE_TITLE[otherMode(mode)]} link stays on.` : ''} A new link gets a new URL and PIN.`}
        onConfirm={stop} onCancel={() => setConfirmStop(false)} />
    </div>
  );
}

function NewLink({ tab, mode, settings, startOpen }: { tab: Terminal; mode: ShareMode; settings: ShareServerSettings; startOpen: boolean }) {
  const allowed = mode === 'view' || interactAllowedFor(tab);
  const d = settings.defaults;
  const [open, setOpen] = useState(startOpen && allowed);
  const p = useApprovalAndTools(d.approval ?? DEFAULT_APPROVAL, d.tools ?? DEFAULT_SHARE_TOOLS);
  const defaultMinutes = d.minutes === undefined ? DEFAULT_SHARE_MINUTES : d.minutes;
  // Interact needs an end time: a Forever default becomes 2 hours there.
  const [minutes, setMinutes] = useState<number | null>(mode === 'interact' && defaultMinutes === null ? DEFAULT_SHARE_MINUTES : defaultMinutes);
  const [history, setHistory] = useState(false);
  const [maskSecrets, setMaskSecrets] = useState(d.maskSecrets !== false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Always allow is dangerous: Create link waits for "I understand".
  const needsConfirm = mode === 'interact' && p.approval === 'allow' && !p.allowConfirmed;
  const start = async () => {
    setBusy(true); setError(null);
    try {
      const share = await shareApi.startThreadShare(tab.id, mode === 'interact'
        ? { mode, tools: p.tools, minutes, approval: p.approval, history, maskSecrets }
        : { mode, tools: [], minutes, approval: p.approval, history, maskSecrets });
      useShares.getState().put(tab.id, mode, share);
    } catch (e) {
      // 409 exists: this mode already has a live link (made in another tab): show it.
      if (shareErrorCode(e) === 'exists') { setError(`${mode === 'interact' ? 'An' : 'A'} ${MODE_TITLE[mode]} link is already live.`); void useShares.getState().loadThread(tab.id); }
      else setError(errorText(e));
    } finally { setBusy(false); }
  };

  if (!allowed) {
    return <span data-testid="share-interact-hint" style={hintLine}>{INTERACT_NEEDS_CLAUDE}</span>;
  }
  if (!open) {
    return (
      <div>
        <Button variant="ghost" size="sm" icon={<Plus size={14} />} onClick={() => setOpen(true)}>Create link</Button>
      </div>
    );
  }
  return (
    <div data-testid="share-new" data-mode={mode} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      {mode === 'interact' && <InteractFields tab={tab} {...p} confirm />}
      <Field title="Earlier messages">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
          <span style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
            <span style={{ fontSize: fontVar(13) }}>Include earlier messages</span>
            <span style={hintLine}>{history ? HISTORY_HINT : HISTORY_OFF_HINT}</span>
          </span>
          <Toggle on={history} label="Include earlier messages" onClick={() => setHistory((h) => !h)} />
        </div>
      </Field>
      <HideSecretsField on={maskSecrets} onToggle={() => setMaskSecrets((m) => !m)} />
      <DurationField title="Duration" aria="Duration" mode={mode} minutes={minutes} setMinutes={setMinutes} />
      {error && <span role="alert" style={errorLine}>{error}</span>}
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
        {!startOpen && <Button variant="secondary" size="sm" disabled={busy} onClick={() => setOpen(false)}>Cancel</Button>}
        <Button variant="primary" size="sm" loading={busy} disabled={needsConfirm} onClick={() => void start()}>Create link</Button>
      </div>
    </div>
  );
}

/** One link of the thread: its title and hint, then the live link or the form to make it. */
function LinkSection({ tab, mode, shares, settings, startOpen }: { tab: Terminal; mode: ShareMode; shares: ThreadShares; settings: ShareServerSettings | null; startOpen: boolean }) {
  const share = shares[mode];
  const Icon = mode === 'view' ? Eye : ChatCircleText;
  return (
    <section data-testid={`share-section-${mode}`} aria-label={`${MODE_TITLE[mode]} link`} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Icon size={16} weight="bold" color={share ? 'var(--color-accent)' : 'var(--color-text-secondary)'} />
          <span style={{ fontSize: fontVar(14), fontWeight: 600, color: 'var(--color-text-primary)' }}>{MODE_TITLE[mode]}</span>
          {share && (
            <span data-testid="share-live-tag" style={{ font: `500 ${fontVar(9.5)} var(--font-mono)`, letterSpacing: '0.6px', textTransform: 'uppercase', color: 'var(--color-accent)', border: '1px solid color-mix(in srgb, var(--color-accent) 50%, transparent)', borderRadius: 'var(--radius-xs)', padding: '1px 5px' }}>
              Live · {share.viewers.length}
            </span>
          )}
        </div>
        <span style={hintLine}>{MODE_HINT[mode]}</span>
      </div>
      {mode === 'interact' && <InteractWarning />}
      {share ? (
        <ActiveLink key={share.id} tab={tab} share={share} otherLive={!!shares[otherMode(mode)]} />
      ) : settings?.configured ? (
        <NewLink tab={tab} mode={mode} settings={settings} startOpen={startOpen} />
      ) : (
        <span style={hintLine}>Set up the share server in Settings › Sharing to make this link.</span>
      )}
    </section>
  );
}

/** With no live link, the form of the default mode opens (View only where Interact is not offered). */
const startMode = (tab: Terminal, settings: ShareServerSettings | null): ShareMode =>
  settings?.defaults.mode === 'interact' && interactAllowedFor(tab) ? 'interact' : 'view';

function NotConfigured({ onClose }: { onClose: () => void }) {
  return (
    <div data-testid="share-not-configured" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <p style={{ ...body, margin: 0 }}>
        A share goes through your own share server. Add the server address and its owner secret in Settings › Sharing first.
      </p>
      <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
        <Button variant="primary" size="md" onClick={() => { onClose(); useNavigation.getState().navigate({ view: 'settings', section: 'sharing' }); }}>Open Sharing settings</Button>
      </div>
    </div>
  );
}

/**
 * The Share dialog of one thread (spec 2026-12-01): opened from "Share…" in the thread menu and
 * from the share bar. A thread has up to two links at once (owner decision 2026-12-01), so the
 * dialog has two sections, View only and Interact. Each shows its live link (URL, PIN, viewers,
 * time left, Change, End link) or a short form to make it. The Interact settings (viewer messages,
 * tools) are only in the Interact section; Forever is only in the View only section. Ending one
 * link leaves the other on. With no live link and no share server set up, it says how to set one
 * up. While it is open it reads the links again every 5 s, besides the `share:changed` events.
 */
export function ShareThreadModal({ tab, onClose }: { tab: Terminal; onClose: () => void }) {
  const isMobile = useIsMobile();
  const shares = useShares((s) => s.live[tab.id] ?? NO_SHARES);
  const anyLive = !!(shares.view || shares.interact);
  const [settings, setSettings] = useState<ShareServerSettings | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    void Promise.all([
      shareApi.getShareServerSettings().then((s) => { if (alive) setSettings(s); }).catch((e) => { if (alive) setLoadError(e instanceof Error ? e.message : String(e)); }),
      useShares.getState().loadThread(tab.id),
    ]).finally(() => { if (alive) setLoaded(true); });
    const t = setInterval(() => { void useShares.getState().loadThread(tab.id); }, SHARE_POLL_MS);
    return () => { alive = false; clearInterval(t); };
  }, [tab.id]);

  return (
    <Modal open sheet={isMobile} title="Share thread" onClose={onClose}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14, paddingBottom: isMobile ? 8 : 0 }}>
        {!loaded ? (
          <span style={body}>Loading…</span>
        ) : !anyLive && loadError && !settings ? (
          <span role="alert" style={{ ...body, color: 'var(--color-status-red)' }}>Could not read the sharing settings. {loadError}</span>
        ) : !anyLive && settings && !settings.configured ? (
          <NotConfigured onClose={onClose} />
        ) : (
          <>
            <p style={{ ...body, margin: 0 }}>Each link has its own PIN. Give the Interact link only to people who may send messages.</p>
            <LinkSection tab={tab} mode="view" shares={shares} settings={settings} startOpen={!anyLive && startMode(tab, settings) === 'view'} />
            <div style={{ height: 1, background: 'var(--color-hover)' }} />
            <LinkSection tab={tab} mode="interact" shares={shares} settings={settings} startOpen={!anyLive && startMode(tab, settings) === 'interact'} />
          </>
        )}
      </div>
    </Modal>
  );
}
