import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, CaretRight, Check, Copy, Info, Plus, Warning } from '@phosphor-icons/react';
import type { Terminal } from '../../api/types';
import { shareApi, shareErrorCode, shareErrorText, turnRuns, type ShareApproval, type ShareInfo, type ShareMode, type ShareServerSettings, type ShareTabOption, type ThreadShares } from '../../api/share';
import { NO_SHARES, useShares } from '../../stores/shares';
import { useHint } from '../../stores/hint';
import { useNavigation } from '../../stores/navigation';
import { useIsMobile } from '../../hooks/useIsMobile';
import { copyText } from '../../lib/clipboard';
import { fontVar } from '../../lib/fontSize';
import { viewerColor, viewerInitials } from '../../lib/shareViewers';
import {
  APPROVAL_LOCKED, DEFAULT_SHARE_MINUTES, DEFAULT_SHARE_TOOLS, FOREVER_WARNING, HIDE_SECRETS_HINT, HISTORY_HINT, IMAGES_HINT, IMAGES_NEED_REVIEW, HISTORY_OFF_HINT, INTERACT_NEEDS_CLAUDE, INTERACT_NEEDS_END,
  INTERACT_WARNING, PIN_HINT, SHARE_DURATIONS, durationFromValue, durationValue, formatSharePin, needsAsk, shareLinkWithPin, timeLeft, toolsSummary, withoutDanger,
} from '../../lib/shareTools';
import { Toggle } from '../settings/ui';
import { Modal } from '../common/Modal';
import { ConfirmModal } from '../common/ConfirmModal';
import { Select } from '../common/Select';
import { Segmented } from '../common/Segmented';
import { Button, IconButton, Menu, type MenuItem } from '../ui';
import { ShareToolChecks } from './ShareToolChecks';
import { APPROVAL_OPTIONS, AllowWarning, DEFAULT_APPROVAL } from './ApprovalPolicy';
import { featuresOf } from '../../lib/harnessFeatures';

/** How often the open dialog reads the share again, besides the `share:changed` events. */
export const SHARE_POLL_MS = 5000;

/** A new share can be Interact only on a harness with the share tool gate (core's `features.shareInteract`). */
export const interactAllowedFor = (tab: Pick<Terminal, 'type'>): boolean => featuresOf(tab.type).shareInteract;
/** Allow images (spec 2026-12-01-share-viewer-images-design.md): an Interact-capable thread on the Pretty transport only. */
export const imagesAllowedFor = (tab: Pick<Terminal, 'type' | 'config'>): boolean =>
  interactAllowedFor(tab) && (tab.config as { transport?: string } | undefined)?.transport === 'structured';

/** The two links of a thread (owner decision 2026-12-01): one per mode, each with its own URL and PIN. */
export const MODE_TITLE: Record<ShareMode, string> = { view: 'View only', interact: 'Interact' };
const MODES: readonly ShareMode[] = ['view', 'interact'];
const otherMode = (m: ShareMode): ShareMode => (m === 'view' ? 'interact' : 'view');
/** The line over a form with no link yet. */
const NO_LINK: Record<ShareMode, string> = {
  view: 'No View only link yet. People with it watch the thread and cannot send messages.',
  interact: 'No Interact link yet. People with it can also send messages.',
};

const label: React.CSSProperties = { font: `500 ${fontVar(10)} var(--font-mono)`, letterSpacing: '1px', textTransform: 'uppercase', color: 'var(--color-text-tertiary)' };
const body: React.CSSProperties = { fontSize: fontVar(13), lineHeight: 1.5, color: 'var(--color-text-secondary)' };
const mono: React.CSSProperties = { font: `400 ${fontVar(12.5)} var(--font-mono)`, color: 'var(--color-text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0, flex: 1 };
const hintLine: React.CSSProperties = { fontSize: fontVar(12), lineHeight: 1.4, color: 'var(--color-text-tertiary)' };
const errorLine: React.CSSProperties = { fontSize: fontVar(12.5), color: 'var(--color-status-red)' };
const column = (gap: number): React.CSSProperties => ({ display: 'flex', flexDirection: 'column', gap, minWidth: 0 });

/** The durations; Forever only in the View only link (security review: an Interact link needs an end time). */
const durationOptions = (mode: ShareMode) => SHARE_DURATIONS.filter((d) => d.minutes !== null || mode === 'view').map((d) => ({ value: durationValue(d.minutes), label: d.label }));
/** The Extend menu: a new end time counted from now. "When I end it" only on the View only link. */
const EXTEND_CHOICES: { minutes: number | null; label: string }[] = [
  { minutes: 60, label: '1 hour from now' },
  { minutes: 120, label: '2 hours from now' },
  { minutes: 480, label: '8 hours from now' },
  { minutes: null, label: 'When I end it' },
];
/** The MCP servers the thread was started with (Thread details lists the same), for one box each. */
const mcpServersOf = (tab: Terminal): string[] => {
  const list = (tab.config as { toolsAvailable?: unknown } | undefined)?.toolsAvailable;
  return Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : [];
};

// ---- rows ---------------------------------------------------------------------------------------

/** The settings card: rows split by a hairline. Falsy children are skipped. */
function Rows({ children }: { children: React.ReactNode }) {
  const rows = (Array.isArray(children) ? children.flat() : [children]).filter(Boolean) as React.ReactNode[];
  return (
    <div style={{ border: '1px solid var(--color-border)', borderRadius: 'var(--radius-md)', background: 'var(--color-pane)', overflow: 'hidden' }}>
      {rows.map((r, i) => <div key={i} style={{ borderTop: i > 0 ? '1px solid var(--color-border)' : 'none' }}>{r}</div>)}
    </div>
  );
}
const rowStyle: React.CSSProperties = { display: 'flex', alignItems: 'center', gap: 12, padding: '10px 12px', minWidth: 0 };
const rowTitle: React.CSSProperties = { fontSize: fontVar(13), color: 'var(--color-text-primary)' };

/** A row with a title, an optional help line, and a control on the right. */
function Row({ title, hint, children }: { title: string; hint?: React.ReactNode; children?: React.ReactNode }) {
  return (
    <div style={rowStyle}>
      <span style={{ ...column(2), flex: 1 }}>
        <span style={rowTitle}>{title}</span>
        {hint && <span style={hintLine}>{hint}</span>}
      </span>
      {children}
    </div>
  );
}

function SwitchRow({ title, hint, on, onToggle, disabled }: { title: string; hint: React.ReactNode; on: boolean; onToggle: () => void; disabled?: boolean }) {
  return <Row title={title} hint={hint}><Toggle on={on} label={title} disabled={disabled} onClick={onToggle} /></Row>;
}

// ---- share tabs (2026-12-02): Show Inbox, Show Files -------------------------------------------------

const FILES_HINT = 'Viewers can open the files git tracks in this thread’s folder. Read only. Secret files never show.';
/** The help line of a tab's switch. Inbox follows "Include earlier messages": off, only new items show. */
function tabHint(t: ShareTabOption, history: boolean): string {
  if (t.unavailable) return t.unavailable;
  if (t.id === 'files') return FILES_HINT;
  if (t.id === 'previews:inbox') {
    if (!history) return 'Only new Inbox items from this thread show. Secrets never show.';
    const n = t.count ?? 0;
    return `${n} ${n === 1 ? 'item' : 'items'} from this thread’s Inbox show, and new ones. Secrets never show.`;
  }
  return t.hint ?? `What ${t.label} shows for this thread.`;
}

/**
 * One switch per tab, off by default. A tab that cannot show is disabled unless it is on (so it can go off).
 * An array, not a fragment: `Rows` draws its hairline between its direct children.
 */
function tabRows({ options, on, history, onToggle, disabled }: { options: ShareTabOption[] | null; on: string[]; history: boolean; onToggle: (id: string) => void; disabled?: boolean }): React.ReactNode[] {
  return (options ?? []).map((t) => {
    const isOn = on.includes(t.id);
    return (
      <SwitchRow key={t.id} title={`Show ${t.label}`} on={isOn} disabled={disabled || (!!t.unavailable && !isOn)} onToggle={() => onToggle(t.id)}
        hint={<span data-testid={`share-tab-hint-${t.id}`}>{tabHint(t, history)}</span>} />
    );
  });
}

/** The tabs on, in the order the daemon lists them. */
const toggled = (options: ShareTabOption[], on: string[], id: string): string[] => {
  const next = on.includes(id) ? on.filter((x) => x !== id) : [...on, id];
  const order = options.map((t) => t.id);
  return [...next].sort((a, b) => (order.indexOf(a) + 1 || 99) - (order.indexOf(b) + 1 || 99));
};

/**
 * Messages (owner, 2026-12-01): the 3-way switch in place. A full-control tool locks it to Ask me.
 * Always allow shows the red warning under it; `allowExtra` goes in that box (the "I understand"
 * tick and, on a live link, Save changes and Cancel).
 */
function MessagesRow({ value, onChange, locked, allowExtra, disabled }: {
  value: ShareApproval; onChange: (a: ShareApproval) => void; locked: boolean; allowExtra?: React.ReactNode; disabled?: boolean;
}) {
  const options = APPROVAL_OPTIONS.map((o) => ({
    value: o.value, label: o.value === 'ask' ? 'Ask me' : o.label, disabled: disabled || (locked && o.value !== 'ask'),
  }));
  const picked = APPROVAL_OPTIONS.find((o) => o.value === value);
  return (
    <div style={{ ...column(6), padding: '10px 12px' }}>
      <span style={label}>Messages</span>
      <Segmented ariaLabel="Viewer messages" value={value} options={options} onChange={(v) => onChange(v as ShareApproval)} style={{ maxWidth: undefined }} />
      <span data-testid="share-messages-hint" style={hintLine}>{picked?.recommended ? `Recommended. ${picked.hint}` : picked?.hint}</span>
      {locked && <span data-testid="share-approval-locked" style={{ ...hintLine, color: 'var(--color-text-secondary)' }}>{APPROVAL_LOCKED}</span>}
      {value === 'allow' && allowExtra}
    </div>
  );
}

/** Tools: a row with its value; it opens the Tools sub-page. */
function ToolsRow({ tools, onOpen }: { tools: string[]; onOpen: () => void }) {
  const danger = needsAsk(tools);
  return (
    <button type="button" onClick={onOpen} style={{ ...rowStyle, width: '100%', background: 'none', border: 'none', font: 'inherit', textAlign: 'left', cursor: 'pointer', color: 'inherit' }}>
      <span style={{ ...column(2), flex: 1 }}>
        <span style={rowTitle}>Tools</span>
        <span style={{ ...hintLine, display: 'flex', alignItems: 'center', gap: 5, minWidth: 0 }}>
          {danger && <Warning data-testid="share-tools-danger" size={12} weight="bold" aria-hidden style={{ color: 'var(--color-status-red)', flexShrink: 0 }} />}
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{toolsSummary(tools)}</span>
        </span>
      </span>
      <CaretRight size={13} aria-hidden style={{ color: 'var(--color-text-tertiary)', flexShrink: 0 }} />
    </button>
  );
}

/**
 * The Tools sub-page inside the dialog: a back arrow, the two groups (Dispatch tools, MCP servers),
 * and Save. It edits a copy: Back drops the changes, Save hands them to the caller.
 */
function ToolsPage({ tab, initial, approval, onBack, onSave, busy, error }: {
  tab: Terminal; initial: string[]; approval: ShareApproval; onBack: () => void; onSave: (tools: string[]) => void; busy?: boolean; error?: string | null;
}) {
  const [draft, setDraft] = useState(initial);
  return (
    <div data-testid="share-tools-page" style={column(14)}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginLeft: -6 }}>
        <IconButton size="sm" label="Back" icon={<ArrowLeft size={15} />} onClick={onBack} />
        <span style={{ fontSize: fontVar(14), fontWeight: 600, color: 'var(--color-text-primary)' }}>Tools</span>
      </div>
      <ShareToolChecks value={draft} onChange={setDraft} approval={needsAsk(draft) ? 'ask' : approval} mcpServers={mcpServersOf(tab)} />
      {error && <span role="alert" style={errorLine}>{error}</span>}
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
        <Button variant="primary" size="sm" loading={busy} disabled={busy} onClick={() => onSave(draft)}>Save</Button>
      </div>
    </div>
  );
}

/** One quiet line with an info icon (the history note; on Interact, the warning about the whole history). */
function InfoLine({ children }: { children: React.ReactNode }) {
  return (
    <div role="note" style={{ ...hintLine, display: 'flex', alignItems: 'flex-start', gap: 6 }}>
      <Info size={13} aria-hidden style={{ flexShrink: 0, marginTop: 2 }} />
      <span>{children}</span>
    </div>
  );
}

const interactWarning = <span data-testid="share-interact-warning">{INTERACT_WARNING}</span>;

/**
 * The policy, the tools and their rule (second review, M6): a full-control tool (Fetch web pages,
 * Edit, Run, an MCP server) needs "Ask me every time". Tools with one set that policy, and the other
 * choices stay off while one is on. An older default with another policy loses those tools here.
 */
function useApprovalAndTools(initialApproval: ShareApproval, initialTools: string[]) {
  const [approval, setApprovalRaw] = useState<ShareApproval>(initialApproval);
  const [tools, setToolsRaw] = useState<string[]>(initialApproval === 'ask' ? initialTools : withoutDanger(initialTools));
  const [allowConfirmed, setAllowConfirmed] = useState(false);
  const setApproval = (a: ShareApproval) => { setApprovalRaw(a); setAllowConfirmed(false); if (a !== 'ask') setToolsRaw((t) => withoutDanger(t)); };
  const setTools = (t: string[]) => { setToolsRaw(t); if (needsAsk(t)) { setApprovalRaw('ask'); setAllowConfirmed(false); } };
  return { approval, setApproval, tools, setTools, allowConfirmed, setAllowConfirmed };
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

function CopyRow({ title, value, copyLabel, copied }: { title: string; value: string; copyLabel: string; copied: string }) {
  const [done, doCopy] = useCopied();
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
      <span style={{ ...label, width: 30, flexShrink: 0 }}>{title}</span>
      <span data-testid={`share-${title.toLowerCase()}`} style={mono} title={value}>{value}</span>
      <IconButton size="sm" label={copyLabel} icon={copyIcon(done)} onClick={() => void doCopy(value, copied)} />
    </div>
  );
}

const sep = <span aria-hidden style={{ color: 'var(--color-text-tertiary)' }}>·</span>;

function Avatars({ share }: { share: ShareInfo }) {
  const shown = share.viewers.slice(0, 4);
  if (shown.length === 0) return null;
  return (
    <span aria-hidden style={{ display: 'inline-flex' }}>
      {shown.map((v, i) => (
        <span key={v.vid} style={{
          width: 20, height: 20, marginLeft: i === 0 ? 0 : -5, borderRadius: '50%', border: '2px solid var(--color-modal)', boxSizing: 'content-box',
          display: 'inline-flex', alignItems: 'center', justifyContent: 'center', background: viewerColor(v), color: 'var(--color-on-accent)', font: `600 ${fontVar(9)} var(--font-sans)`,
        }}>{viewerInitials(v.name)}</span>
      ))}
    </span>
  );
}

// ---- a live link --------------------------------------------------------------------------------

function ActiveLink({ tab, share, otherLive, tabOptions }: { tab: Terminal; share: ShareInfo; otherLive: boolean; tabOptions: ShareTabOption[] | null }) {
  const mode = share.mode;
  const [now, setNow] = useState(() => Date.now());
  const approval = share.approval ?? DEFAULT_APPROVAL;
  const [busy, setBusy] = useState<'save' | 'extend' | 'stop' | 'brake' | 'mask' | 'images' | 'tabs' | 'history' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmStop, setConfirmStop] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  // Always allow on a live link waits for "I understand" and Save changes (the same confirm as a new link).
  const [pendingAllow, setPendingAllow] = useState(false);
  const [allowConfirmed, setAllowConfirmed] = useState(false);
  const [extendOpen, setExtendOpen] = useState(false);
  const timeRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (share.expiresAt === null) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [share.expiresAt]);

  /** One PATCH or DELETE; true when it worked. */
  const run = async (kind: 'save' | 'extend' | 'stop' | 'mask' | 'images' | 'tabs' | 'history', fn: () => Promise<ShareInfo | null>): Promise<boolean> => {
    setBusy(kind); setError(null);
    try { useShares.getState().put(tab.id, mode, await fn()); return true; }
    catch (e) {
      setError(shareErrorText(e));
      // The link ended elsewhere (expired, PIN abuse, another tab): show what is live now.
      const code = shareErrorCode(e);
      if (code === 'no_share' || code === 'share_gone') void useShares.getState().loadThread(tab.id);
      return false;
    }
    finally { setBusy(null); }
  };
  // The mode never goes in a PATCH: a link keeps the mode it was made with.
  const change = (kind: 'save' | 'extend' | 'mask' | 'images' | 'tabs' | 'history', input: Parameters<typeof shareApi.changeThreadShare>[2]) => run(kind, () => shareApi.changeThreadShare(tab.id, mode, input));
  const pickApproval = (a: ShareApproval) => {
    setAllowConfirmed(false);
    if (a === 'allow') { setPendingAllow(true); return; }
    setPendingAllow(false);
    void change('save', { tools: a === 'ask' ? share.tools : withoutDanger(share.tools), approval: a });
  };
  const saveAllow = async () => { if (await change('save', { tools: withoutDanger(share.tools), approval: 'allow' })) setPendingAllow(false); };
  const saveTools = async (tools: string[]) => {
    if (await change('save', { tools, approval: needsAsk(tools) ? 'ask' : approval })) { setToolsOpen(false); setPendingAllow(false); }
  };
  const maskSecrets = share.maskSecrets !== false;
  // Allow images: an Interact link of a Pretty thread; Always allow turns it off (the daemon does too).
  const imagesRow = mode === 'interact' && share.kind === 'pretty';
  const imagesBlocked = approval === 'allow' || pendingAllow;
  const images = share.images === true && !imagesBlocked;
  const stop = () => { setConfirmStop(false); void run('stop', async () => { await shareApi.stopThreadShare(tab.id, mode); return null; }); };
  const [linkDone, doCopyLink] = useCopied();
  const [, doCopyBare] = useCopied();
  const brake = async () => {
    setBusy('brake'); setError(null);
    try { await shareApi.stopViewerTurn(tab.id); void useShares.getState().loadThread(tab.id); }
    catch (e) { setError(shareErrorText(e)); }
    finally { setBusy(null); }
  };
  const extendItems: MenuItem[] = EXTEND_CHOICES.filter((c) => c.minutes !== null || mode === 'view')
    .map((c) => ({ id: String(c.minutes), label: c.label, onSelect: () => void change('extend', { minutes: c.minutes }) }));

  if (toolsOpen) {
    return <ToolsPage tab={tab} initial={share.tools} approval={approval} busy={busy === 'save'} error={error}
      onBack={() => { setToolsOpen(false); setError(null); }} onSave={(t) => void saveTools(t)} />;
  }

  const n = share.viewers.length;
  return (
    <div data-testid="share-active" data-mode={mode} style={column(12)}>
      <div style={{ ...column(6), border: '1px solid var(--color-border)', borderRadius: 'var(--radius-md)', background: 'var(--color-base)', padding: '8px 8px 8px 12px' }}>
        {/* One copy action (owner request 2026-12-02): the link with its PIN in the fragment opens the thread. */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
          <span style={{ ...label, width: 30, flexShrink: 0 }}>Link</span>
          <span data-testid="share-link" style={mono} title={share.url}>{share.url}</span>
          <Button variant="secondary" size="sm" icon={copyIcon(linkDone)} onClick={() => void doCopyLink(shareLinkWithPin(share.url, share.pin), 'Link with PIN copied')}>Copy link with PIN</Button>
        </div>
        <span data-testid="share-pin-hint" style={{ ...hintLine, fontSize: fontVar(11.5) }}>{PIN_HINT[mode]}</span>
        {/* The quiet way, for owners who send the link and the PIN on two channels. */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0, borderTop: '1px solid var(--color-border)', paddingTop: 6 }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <CopyRow title="PIN" value={formatSharePin(share.pin)} copyLabel="Copy PIN" copied="PIN copied" />
          </div>
          <button type="button" onClick={() => void doCopyBare(share.url, 'Link copied without the PIN')}
            style={{ background: 'none', border: 'none', padding: 0, flexShrink: 0, font: 'inherit', fontSize: fontVar(12), color: 'var(--color-text-secondary)', cursor: 'pointer', borderBottom: '1px dashed var(--color-text-tertiary)' }}>
            Copy without PIN
          </button>
        </div>
      </div>

      <div data-testid="share-status" style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: fontVar(12.5), color: 'var(--color-text-secondary)', minWidth: 0 }}>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, color: 'var(--color-text-primary)' }}>
          <span aria-hidden style={{ width: 7, height: 7, borderRadius: '50%', background: share.hostOnline ? 'var(--color-status-green)' : 'var(--color-status-red)' }} />
          {share.hostOnline ? 'Live' : 'Offline'}
        </span>
        {sep}
        <span data-testid="share-viewers" title={share.viewers.map((v) => v.name).join(', ') || undefined} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <Avatars share={share} />
          {n === 0 ? 'No one yet' : `${n} watching`}
        </span>
        {sep}
        <button ref={timeRef} type="button" data-testid="share-time-left" aria-haspopup="menu" aria-expanded={extendOpen} title="Extend"
          onClick={() => setExtendOpen((o) => !o)} disabled={busy !== null}
          style={{ background: 'none', border: 'none', padding: 0, font: 'inherit', color: 'inherit', cursor: 'pointer', borderBottom: '1px dashed var(--color-text-tertiary)' }}>
          {timeLeft(share.expiresAt, now)}
        </button>
        <Menu open={extendOpen} onClose={() => setExtendOpen(false)} anchor={timeRef} items={extendItems} label="End the link in" />
      </div>
      {!share.hostOnline && (
        <span style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: fontVar(12.5), color: 'var(--color-status-red)' }}>
          <Warning size={13} weight="bold" aria-hidden style={{ flexShrink: 0 }} />
          <span data-testid="share-offline">Not connected to the share server.</span>
        </span>
      )}

      {mode === 'interact' && turnRuns(share) && share.viewerTurn && (
        <div data-testid="share-viewer-turn" style={{ ...rowStyle, justifyContent: 'space-between', flexWrap: 'wrap', border: '1px solid var(--color-border)', borderRadius: 'var(--radius-md)' }}>
          <span style={{ fontSize: fontVar(13) }}>{share.viewerTurn.name}'s message is running.</span>
          <Button variant="danger" size="sm" loading={busy === 'brake'} disabled={busy !== null} onClick={() => void brake()}>Stop the viewer's turn</Button>
        </div>
      )}

      <Rows>
        {mode === 'interact' && (
          <MessagesRow value={pendingAllow ? 'allow' : approval} onChange={pickApproval} locked={needsAsk(share.tools)} disabled={busy !== null}
            allowExtra={(
              <AllowWarning confirm={pendingAllow} confirmed={allowConfirmed} onConfirmed={setAllowConfirmed}>
                {pendingAllow && (
                  <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                    <Button variant="secondary" size="sm" disabled={busy !== null} onClick={() => { setPendingAllow(false); setAllowConfirmed(false); }}>Cancel</Button>
                    <Button variant="danger" size="sm" loading={busy === 'save'} disabled={busy !== null || !allowConfirmed} onClick={() => void saveAllow()}>Save changes</Button>
                  </div>
                )}
              </AllowWarning>
            )} />
        )}
        {mode === 'interact' && <ToolsRow tools={share.tools} onOpen={() => { setError(null); setToolsOpen(true); }} />}
        {/* Live in both modes: the daemon sends the room a new snapshot with the earlier messages, or without them. */}
        <SwitchRow title="Show earlier messages" hint={share.history ? HISTORY_HINT : HISTORY_OFF_HINT} on={share.history} disabled={busy !== null}
          onToggle={() => void change('history', { history: !share.history })} />
        <SwitchRow title="Hide secrets" hint={HIDE_SECRETS_HINT} on={maskSecrets} disabled={busy !== null} onToggle={() => void change('mask', { maskSecrets: !maskSecrets })} />
        {imagesRow && (
          <SwitchRow title="Allow images" hint={imagesBlocked ? IMAGES_NEED_REVIEW : IMAGES_HINT} on={images} disabled={busy !== null || imagesBlocked}
            onToggle={() => void change('images', { images: !images })} />
        )}
        {tabRows({ options: tabOptions, on: share.tabs ?? [], history: share.history, disabled: busy !== null,
          onToggle: (id) => void change('tabs', { tabs: toggled(tabOptions ?? [], share.tabs ?? [], id) }) })}
      </Rows>

      {mode === 'interact' && <InfoLine>{interactWarning}</InfoLine>}

      {error && <span role="alert" style={errorLine}>{error}</span>}

      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <span style={{ flex: 1 }} />
        <Button variant="danger" size="sm" loading={busy === 'stop'} disabled={busy !== null} onClick={() => setConfirmStop(true)}>End link</Button>
      </div>
      <ConfirmModal open={confirmStop} title={`End the ${MODE_TITLE[mode]} link?`} danger confirmLabel="End link"
        message={`This link stops working at once and its viewers are disconnected.${otherLive ? ` The ${MODE_TITLE[otherMode(mode)]} link stays on.` : ''} A new link gets a new URL, PIN and encryption key.`}
        onConfirm={stop} onCancel={() => setConfirmStop(false)} />
    </div>
  );
}

// ---- no link yet --------------------------------------------------------------------------------

function NewLink({ tab, mode, settings, tabOptions }: { tab: Terminal; mode: ShareMode; settings: ShareServerSettings; tabOptions: ShareTabOption[] | null }) {
  const d = settings.defaults;
  const p = useApprovalAndTools(d.approval ?? DEFAULT_APPROVAL, d.tools ?? DEFAULT_SHARE_TOOLS);
  const defaultMinutes = d.minutes === undefined ? DEFAULT_SHARE_MINUTES : d.minutes;
  // Interact needs an end time: a Forever default becomes 2 hours there.
  const [minutes, setMinutes] = useState<number | null>(mode === 'interact' && defaultMinutes === null ? DEFAULT_SHARE_MINUTES : defaultMinutes);
  const [history, setHistory] = useState(false);
  const [maskSecrets, setMaskSecrets] = useState(d.maskSecrets !== false);
  // Allow images: off by default; an Interact link of a Pretty thread only; never under Always allow.
  const [imagesPick, setImages] = useState(false);
  const imagesRow = mode === 'interact' && imagesAllowedFor(tab);
  const imagesBlocked = p.approval === 'allow';
  const images = imagesPick && !imagesBlocked;
  // Every tab is off until the owner turns it on.
  const [tabsOn, setTabsOn] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [toolsOpen, setToolsOpen] = useState(false);
  // Always allow is dangerous: Create waits for "I understand".
  const needsConfirm = mode === 'interact' && p.approval === 'allow' && !p.allowConfirmed;
  const start = async () => {
    setBusy(true); setError(null);
    try {
      // An older daemon has no tabs route (tabOptions null): the POST stays as it was.
      const tabs = tabOptions ? { tabs: tabsOn.filter((id) => tabOptions.some((t) => t.id === id && !t.unavailable)) } : {};
      const share = await shareApi.startThreadShare(tab.id, mode === 'interact'
        ? { mode, tools: p.tools, minutes, approval: p.approval, history, maskSecrets, ...(imagesRow ? { images } : {}), ...tabs }
        : { mode, tools: [], minutes, approval: p.approval, history, maskSecrets, ...tabs });
      useShares.getState().put(tab.id, mode, share);
    } catch (e) {
      // 409 exists: this mode already has a live link (made in another tab): show it.
      if (shareErrorCode(e) === 'exists') { setError(`${mode === 'interact' ? 'An' : 'A'} ${MODE_TITLE[mode]} link is already live.`); void useShares.getState().loadThread(tab.id); }
      else setError(shareErrorText(e));
    } finally { setBusy(false); }
  };

  if (toolsOpen) {
    return <ToolsPage tab={tab} initial={p.tools} approval={p.approval} onBack={() => setToolsOpen(false)} onSave={(t) => { p.setTools(t); setToolsOpen(false); }} />;
  }
  return (
    <div data-testid="share-new" data-mode={mode} style={column(12)}>
      <span style={hintLine}>{NO_LINK[mode]}</span>
      <Rows>
        {mode === 'interact' && (
          <MessagesRow value={p.approval} onChange={p.setApproval} locked={needsAsk(p.tools)}
            allowExtra={<AllowWarning confirm confirmed={p.allowConfirmed} onConfirmed={p.setAllowConfirmed} />} />
        )}
        {mode === 'interact' && <ToolsRow tools={p.tools} onOpen={() => setToolsOpen(true)} />}
        <div style={column(0)}>
          <Row title="Ends after" hint={mode === 'interact' ? <span data-testid="share-needs-end">{INTERACT_NEEDS_END}</span> : undefined}>
            <Select ariaLabel="Duration" value={durationValue(minutes)} onChange={(v) => setMinutes(durationFromValue(v))} options={durationOptions(mode)} style={{ width: 132 }} />
          </Row>
          {minutes === null && mode === 'view' && (
            <div role="note" data-testid="share-forever-warning" style={{ ...hintLine, display: 'flex', alignItems: 'flex-start', gap: 6, padding: '0 12px 10px', color: 'var(--color-status-yellow)' }}>
              <Warning size={13} weight="bold" aria-hidden style={{ flexShrink: 0, marginTop: 1 }} />
              <span>{FOREVER_WARNING}</span>
            </div>
          )}
        </div>
        <SwitchRow title="Include earlier messages" hint={history ? HISTORY_HINT : HISTORY_OFF_HINT} on={history} onToggle={() => setHistory((h) => !h)} />
        <SwitchRow title="Hide secrets" hint={HIDE_SECRETS_HINT} on={maskSecrets} onToggle={() => setMaskSecrets((m) => !m)} />
        {imagesRow && (
          <SwitchRow title="Allow images" hint={imagesBlocked ? IMAGES_NEED_REVIEW : IMAGES_HINT} on={images} disabled={imagesBlocked} onToggle={() => setImages((x) => !x)} />
        )}
        {tabRows({ options: tabOptions, on: tabsOn, history, onToggle: (id) => setTabsOn((on) => toggled(tabOptions ?? [], on, id)) })}
      </Rows>
      {mode === 'interact' && <InfoLine>{interactWarning}</InfoLine>}
      {error && <span role="alert" style={errorLine}>{error}</span>}
      <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
        <Button variant="primary" size="sm" icon={<Plus size={13} />} loading={busy} disabled={needsConfirm} onClick={() => void start()}>
          {`Create ${MODE_TITLE[mode]} link`}
        </Button>
      </div>
    </div>
  );
}

// ---- the dialog ---------------------------------------------------------------------------------

/** One link's panel: its live link, the form to make it, or why there is none. */
function LinkPanel({ tab, mode, shares, settings, tabOptions }: { tab: Terminal; mode: ShareMode; shares: ThreadShares; settings: ShareServerSettings | null; tabOptions: ShareTabOption[] | null }) {
  const share = shares[mode];
  if (share) return <ActiveLink key={share.id} tab={tab} share={share} otherLive={!!shares[otherMode(mode)]} tabOptions={tabOptions} />;
  if (mode === 'interact' && !interactAllowedFor(tab)) return <span data-testid="share-interact-hint" style={hintLine}>{INTERACT_NEEDS_CLAUDE}</span>;
  // The free relay ended this mode's last link (budget, quota, ban): say why above the form.
  const notice = shares.notice?.mode === mode ? <span role="status" data-testid="share-relay-notice" style={hintLine}>{shares.notice.message}</span> : null;
  if (settings?.configured) return notice ? <div style={column(12)}>{notice}<NewLink tab={tab} mode={mode} settings={settings} tabOptions={tabOptions} /></div> : <NewLink tab={tab} mode={mode} settings={settings} tabOptions={tabOptions} />;
  return <span style={hintLine}>Set up the share server in Settings › Sharing to make this link.</span>;
}

/**
 * The two big tabs across the top (owner, 2026-12-01: "make View Only and Interactive more obvious
 * big clickable header buttons"). One badge each: Inactive (grey) with no link, Active (green) when live.
 */
function LinkTabs({ mode, shares, onPick, gutter }: { mode: ShareMode; shares: ThreadShares; onPick: (m: ShareMode) => void; gutter: number }) {
  return (
    <div role="tablist" aria-label="Links" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', margin: `0 -${gutter}px`, borderBottom: '1px solid var(--color-border-hover)' }}>
      {MODES.map((m) => {
        const on = m === mode;
        const live = !!shares[m];
        return (
          <button key={m} type="button" role="tab" id={`share-tab-${m}`} aria-selected={on} aria-controls={`share-panel-${m}`} onClick={() => onPick(m)}
            style={{
              position: 'relative', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 10, padding: '13px 12px 12px', minWidth: 0,
              background: 'none', border: 'none', cursor: 'pointer', font: `600 ${fontVar(15)} var(--font-sans)`,
              color: on ? 'var(--color-text-primary)' : 'var(--color-text-secondary)',
            }}>
            <span style={{ whiteSpace: 'nowrap' }}>{MODE_TITLE[m]}</span>
            <span data-testid={`share-badge-${m}`} style={{
              font: `600 ${fontVar(9.5)} var(--font-mono)`, letterSpacing: '0.5px', textTransform: 'uppercase', padding: '1px 5px', borderRadius: 'var(--radius-xs)',
              color: live ? 'var(--color-status-green)' : 'var(--color-text-tertiary)',
              border: `1px solid ${live ? 'color-mix(in srgb, var(--color-status-green) 50%, transparent)' : 'var(--color-border-hover)'}`,
              background: live ? 'color-mix(in srgb, var(--color-status-green) 10%, transparent)' : 'transparent',
            }}>{live ? 'Active' : 'Inactive'}</span>
            {on && <span aria-hidden style={{ position: 'absolute', left: 16, right: 16, bottom: -1, height: 2, borderRadius: 'var(--radius-xs)', background: 'var(--color-text-primary)' }} />}
          </button>
        );
      })}
    </div>
  );
}

/** The tab that opens first: the only live link, else the default mode (View only where Interact is not offered). */
const firstMode = (tab: Terminal, settings: ShareServerSettings | null, shares: ThreadShares): ShareMode => {
  if (shares.interact && !shares.view) return 'interact';
  if (shares.view && !shares.interact) return 'view';
  if (shares.view && shares.interact) return 'view';
  return settings?.defaults.mode === 'interact' && interactAllowedFor(tab) ? 'interact' : 'view';
};

function NotConfigured({ onClose }: { onClose: () => void }) {
  return (
    <div data-testid="share-not-configured" style={column(14)}>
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
 * The Share dialog of one thread (spec 2026-12-01, redesign 2026-12-01 option A2): opened from
 * "Share…" in the thread menu and from the share bar. A thread has up to two links at once, one per
 * mode, so the dialog has two big tabs, View only and Interact, each with an Active or Inactive badge.
 * A tab shows its live link (link card, one status line whose time opens the Extend menu, then the
 * Messages switch, the Tools row that opens a sub-page, and Hide secrets) or a short form with the
 * same rows and one Create button. The mode of a link never changes. With no live link and no share
 * server set up, it says how to set one up. While it is open it reads the links again every 5 s,
 * besides the `share:changed` events.
 */
export function ShareThreadModal({ tab, onClose }: { tab: Terminal; onClose: () => void }) {
  const isMobile = useIsMobile();
  const shares = useShares((s) => s.live[tab.id] ?? NO_SHARES);
  const notice = useShares((s) => s.notices[tab.id]);
  const anyLive = !!(shares.view || shares.interact);
  const [settings, setSettings] = useState<ShareServerSettings | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [picked, setPicked] = useState<ShareMode | null>(null);
  // The tabs this thread can show viewers; null: an older daemon with no tabs route (no rows).
  const [tabOptions, setTabOptions] = useState<ShareTabOption[] | null>(null);

  useEffect(() => {
    let alive = true;
    shareApi.getShareTabs(tab.id).then((t) => { if (alive) setTabOptions(t); }).catch(() => { if (alive) setTabOptions(null); });
    void Promise.all([
      shareApi.getShareServerSettings().then((s) => { if (alive) setSettings(s); }).catch((e) => { if (alive) setLoadError(e instanceof Error ? e.message : String(e)); }),
      useShares.getState().loadThread(tab.id),
    ]).finally(() => { if (alive) setLoaded(true); });
    const t = setInterval(() => { void useShares.getState().loadThread(tab.id); }, SHARE_POLL_MS);
    return () => { alive = false; clearInterval(t); };
  }, [tab.id]);

  // The first tab is fixed once everything has loaded, so a Create or an End link never moves it.
  const mode = picked ?? firstMode(tab, settings, shares);
  // `p ??`: a click can land after the tabs show and before this effect runs; the person's choice wins.
  useEffect(() => { if (loaded && picked === null) setPicked((p) => p ?? firstMode(tab, settings, useShares.getState().live[tab.id] ?? NO_SHARES)); }, [loaded, picked, settings, tab]);

  return (
    <Modal open sheet title="Share thread" onClose={onClose} maxWidth={460}>
      <div style={{ ...column(14), paddingBottom: isMobile ? 8 : 0 }}>
        {!loaded ? (
          <span style={body}>Loading…</span>
        ) : !anyLive && loadError && !settings ? (
          <span role="alert" style={{ ...body, color: 'var(--color-status-red)' }}>Could not read the sharing settings. {loadError}</span>
        ) : !anyLive && settings && !settings.configured ? (
          <NotConfigured onClose={onClose} />
        ) : (
          <>
            <LinkTabs mode={mode} shares={shares} onPick={setPicked} gutter={isMobile ? 16 : 20} />
            {MODES.map((m) => (
              <div key={m} role="tabpanel" id={`share-panel-${m}`} aria-labelledby={`share-tab-${m}`} data-testid={`share-section-${m}`} hidden={m !== mode}>
                <LinkPanel tab={tab} mode={m} shares={notice ? { ...shares, notice } : shares} settings={settings} tabOptions={tabOptions} />
              </div>
            ))}
          </>
        )}
      </div>
    </Modal>
  );
}
