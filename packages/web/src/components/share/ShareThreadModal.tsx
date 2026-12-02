import { useEffect, useState } from 'react';
import { Copy, Eye, LinkSimple, Password, Users, Timer, Warning, ChatCircleText } from '@phosphor-icons/react';
import type { Terminal } from '../../api/types';
import { shareApi, type ShareApproval, type ShareInfo, type ShareMode, type ShareServerSettings } from '../../api/share';
import { useShares } from '../../stores/shares';
import { useHint } from '../../stores/hint';
import { useNavigation } from '../../stores/navigation';
import { useIsMobile } from '../../hooks/useIsMobile';
import { copyText } from '../../lib/clipboard';
import { fontVar } from '../../lib/fontSize';
import {
  DEFAULT_SHARE_GROUPS, DEFAULT_SHARE_MINUTES, FOREVER_WARNING, INTERACT_NEEDS_CLAUDE, SHARE_DURATIONS,
  durationFromValue, durationValue, groupsForTools, timeLeft, toolsForGroups, toolsSummary, type ShareToolGroupKey,
} from '../../lib/shareTools';
import { Modal } from '../common/Modal';
import { ConfirmModal } from '../common/ConfirmModal';
import { Segmented } from '../common/Segmented';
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

const MODE_OPTIONS = (interactAllowed: boolean) => [
  { value: 'view', label: 'View only', hint: 'The viewer watches the thread. They cannot send prompts.' },
  { value: 'interact', label: 'Interact', disabled: !interactAllowed, hint: 'The viewer can send prompts. A check screens each prompt before it reaches the thread.' },
];
const APPROVAL_LABEL: Record<ShareApproval, string> = { ask: 'Ask me every time', filter: 'AI filter', allow: 'Always allow' };
const DURATION_OPTIONS = SHARE_DURATIONS.map((d) => ({ value: durationValue(d.minutes), label: d.label }));

function Field({ title, children }: { title: string; children: React.ReactNode }) {
  return <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}><span style={label}>{title}</span>{children}</div>;
}

function ForeverWarning() {
  return (
    <div role="note" data-testid="share-forever-warning" style={{ display: 'flex', alignItems: 'flex-start', gap: 8, padding: '8px 10px', borderRadius: 'var(--radius-md)', border: '1px solid color-mix(in srgb, var(--color-status-yellow) 45%, transparent)', background: 'color-mix(in srgb, var(--color-status-yellow) 10%, transparent)', fontSize: fontVar(12.5), lineHeight: 1.45, color: 'var(--color-text-primary)' }}>
      <Warning size={15} weight="bold" color="var(--color-status-yellow)" style={{ flexShrink: 0, marginTop: 1 }} />
      <span>{FOREVER_WARNING}</span>
    </div>
  );
}

/** The mode, tools and duration of a share: a new one, or the change of a live one. */
function ShareOptions({ mode, setMode, groups, setGroups, minutes, setMinutes, interactAllowed, approval, setApproval, allowConfirmed, setAllowConfirmed }: {
  mode: ShareMode; setMode: (m: ShareMode) => void;
  approval: ShareApproval; setApproval: (a: ShareApproval) => void;
  allowConfirmed: boolean; setAllowConfirmed: (on: boolean) => void;
  groups: ShareToolGroupKey[]; setGroups: (g: ShareToolGroupKey[]) => void;
  minutes: number | null; setMinutes: (m: number | null) => void;
  interactAllowed: boolean;
}) {
  return (
    <>
      <Field title="Mode">
        <Segmented ariaLabel="Share mode" value={mode} onChange={(v) => setMode(v as ShareMode)} options={MODE_OPTIONS(interactAllowed)} />
        {!interactAllowed && <span data-testid="share-interact-hint" style={{ fontSize: fontVar(12), color: 'var(--color-text-tertiary)' }}>{INTERACT_NEEDS_CLAUDE}</span>}
      </Field>
      {mode === 'interact' && (
        <Field title="Viewer messages">
          <ApprovalPolicy value={approval} onChange={setApproval} confirm confirmed={allowConfirmed} onConfirmed={setAllowConfirmed} />
        </Field>
      )}
      {mode === 'interact' && (
        <Field title="Tools">
          <ShareToolChecks value={groups} onChange={setGroups} />
        </Field>
      )}
      <Field title="Duration">
        <Select ariaLabel="Duration" value={durationValue(minutes)} onChange={(v) => setMinutes(durationFromValue(v))} options={DURATION_OPTIONS} style={{ maxWidth: 220 }} />
        {minutes === null && <ForeverWarning />}
      </Field>
    </>
  );
}

function CopyRow({ icon, title, value, copyLabel, copied }: { icon: React.ReactNode; title: string; value: string; copyLabel: string; copied: string }) {
  const copy = async () => {
    try { await copyText(value); useHint.getState().show(copied); } catch { useHint.getState().show('Could not copy'); }
  };
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
      <span aria-hidden style={{ color: 'var(--color-text-tertiary)', display: 'flex', flexShrink: 0 }}>{icon}</span>
      <span style={{ ...label, width: 36, flexShrink: 0 }}>{title}</span>
      <span data-testid={`share-${title.toLowerCase()}`} style={mono} title={value}>{value}</span>
      <IconButton size="sm" label={copyLabel} icon={<Copy size={14} />} onClick={() => void copy()} />
    </div>
  );
}

function ActiveShare({ tab, share }: { tab: Terminal; share: ShareInfo }) {
  const [now, setNow] = useState(() => Date.now());
  const [mode, setMode] = useState<ShareMode>(share.mode);
  const [groups, setGroups] = useState<ShareToolGroupKey[]>(() => (share.tools.length ? groupsForTools(share.tools) : DEFAULT_SHARE_GROUPS));
  const [minutes, setMinutes] = useState<number | null>(DEFAULT_SHARE_MINUTES);
  const shareApproval = share.approval ?? DEFAULT_APPROVAL;
  const [approval, setApproval] = useState<ShareApproval>(shareApproval);
  const [allowConfirmed, setAllowConfirmed] = useState(false);
  const [busy, setBusy] = useState<'save' | 'extend' | 'stop' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmStop, setConfirmStop] = useState(false);
  useEffect(() => {
    if (share.expiresAt === null) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [share.expiresAt]);

  const tools = toolsForGroups(groups);
  const dirty = mode !== share.mode || (mode === 'interact' && (tools.join() !== share.tools.join() || approval !== shareApproval));
  // Switching a live share to Always allow needs the same "I understand" as a new one.
  const needsConfirm = mode === 'interact' && approval === 'allow' && shareApproval !== 'allow' && !allowConfirmed;
  const run = async (kind: 'save' | 'extend' | 'stop', fn: () => Promise<ShareInfo | null>) => {
    setBusy(kind); setError(null);
    try { useShares.getState().put(tab.id, await fn()); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(null); }
  };
  const save = () => run('save', async () => (await shareApi.changeThreadShare(tab.id, mode === 'interact' ? { mode, tools, approval } : { mode, tools: [] })).share);
  const extend = () => run('extend', async () => (await shareApi.changeThreadShare(tab.id, { minutes })).share);
  const stop = () => { setConfirmStop(false); void run('stop', async () => { await shareApi.stopThreadShare(tab.id); return null; }); };

  return (
    <div data-testid="share-active" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <div style={card}>
        <CopyRow icon={<LinkSimple size={15} />} title="Link" value={share.url} copyLabel="Copy link" copied="Link copied" />
        <CopyRow icon={<Password size={15} />} title="PIN" value={share.pin} copyLabel="Copy PIN" copied="PIN copied" />
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: fontVar(13), color: 'var(--color-text-primary)' }}>
        <span data-testid="share-status" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <span aria-hidden style={{ width: 7, height: 7, borderRadius: '50%', background: share.hostOnline ? 'var(--color-accent)' : 'var(--color-status-red)' }} />
          {share.hostOnline ? 'Connected to the share server' : 'Offline: not connected to the share server'}
        </span>
        <span data-testid="share-summary" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          {share.mode === 'view' ? <Eye size={14} /> : <ChatCircleText size={14} />}
          {share.mode === 'view' ? 'View only' : `Interact · ${toolsSummary(share.tools)} · ${APPROVAL_LABEL[shareApproval]}`}
        </span>
        <span data-testid="share-time-left" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <Timer size={14} /> {timeLeft(share.expiresAt, now)}
        </span>
        <span data-testid="share-viewers" style={{ display: 'inline-flex', alignItems: 'flex-start', gap: 6 }}>
          <Users size={14} style={{ marginTop: 2, flexShrink: 0 }} />
          {share.viewers.length === 0 ? 'No one has joined yet' : `Watching: ${share.viewers.map((v) => v.name).join(', ')}`}
        </span>
      </div>

      <div style={{ height: 1, background: 'var(--color-hover)' }} />

      <Field title="Mode">
        <Segmented ariaLabel="Share mode" value={mode} onChange={(v) => setMode(v as ShareMode)} options={MODE_OPTIONS(share.interactAllowed)} />
        {!share.interactAllowed && <span data-testid="share-interact-hint" style={{ fontSize: fontVar(12), color: 'var(--color-text-tertiary)' }}>{INTERACT_NEEDS_CLAUDE}</span>}
      </Field>
      {mode === 'interact' && (
        <Field title="Viewer messages">
          <ApprovalPolicy value={approval} onChange={(a) => { setApproval(a); setAllowConfirmed(false); }} confirm={shareApproval !== 'allow'} confirmed={allowConfirmed} onConfirmed={setAllowConfirmed} />
        </Field>
      )}
      {mode === 'interact' && <Field title="Tools"><ShareToolChecks value={groups} onChange={setGroups} /></Field>}
      {dirty && (
        <div><Button variant="primary" size="sm" loading={busy === 'save'} disabled={busy !== null || needsConfirm} onClick={() => void save()}>Save changes</Button></div>
      )}

      <Field title="Extend">
        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <Select ariaLabel="New duration" value={durationValue(minutes)} onChange={(v) => setMinutes(durationFromValue(v))} options={DURATION_OPTIONS} style={{ width: 160 }} />
          <Button variant="ghost" size="sm" loading={busy === 'extend'} disabled={busy !== null} onClick={() => void extend()}>Extend</Button>
        </div>
        <span style={{ fontSize: fontVar(12), color: 'var(--color-text-tertiary)' }}>Sets the end time again, counted from now.</span>
        {minutes === null && <ForeverWarning />}
      </Field>

      {error && <span role="alert" style={{ fontSize: fontVar(12.5), color: 'var(--color-status-red)' }}>{error}</span>}

      <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
        <Button variant="danger" size="md" loading={busy === 'stop'} disabled={busy !== null} onClick={() => setConfirmStop(true)}>Stop sharing</Button>
      </div>
      <ConfirmModal open={confirmStop} title="Stop sharing?" danger confirmLabel="Stop sharing"
        message="The link stops working at once and every viewer is disconnected. A new share gets a new link and PIN."
        onConfirm={stop} onCancel={() => setConfirmStop(false)} />
    </div>
  );
}

function NewShare({ tab, settings }: { tab: Terminal; settings: ShareServerSettings }) {
  const interactAllowed = interactAllowedFor(tab);
  const [mode, setMode] = useState<ShareMode>(interactAllowed ? settings.defaults.mode : 'view');
  const [groups, setGroups] = useState<ShareToolGroupKey[]>(() => (settings.defaults.tools.length ? groupsForTools(settings.defaults.tools) : DEFAULT_SHARE_GROUPS));
  const [minutes, setMinutes] = useState<number | null>(settings.defaults.minutes === undefined ? DEFAULT_SHARE_MINUTES : settings.defaults.minutes);
  const [approval, setApproval] = useState<ShareApproval>(settings.defaults.approval ?? DEFAULT_APPROVAL);
  const [allowConfirmed, setAllowConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Always allow is dangerous: Start waits for "I understand".
  const needsConfirm = mode === 'interact' && approval === 'allow' && !allowConfirmed;
  const start = async () => {
    setBusy(true); setError(null);
    try {
      const { share } = await shareApi.startThreadShare(tab.id, { mode, tools: mode === 'interact' ? toolsForGroups(groups) : [], minutes, approval });
      useShares.getState().put(tab.id, share);
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  };
  return (
    <div data-testid="share-new" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <p style={{ ...body, margin: 0 }}>
        Anyone with the link and the 6-digit PIN can watch this thread live. Stop sharing at any time.
      </p>
      <ShareOptions mode={mode} setMode={setMode} groups={groups} setGroups={setGroups} minutes={minutes} setMinutes={setMinutes} interactAllowed={interactAllowed}
        approval={approval} setApproval={(a) => { setApproval(a); setAllowConfirmed(false); }} allowConfirmed={allowConfirmed} setAllowConfirmed={setAllowConfirmed} />
      {error && <span role="alert" style={{ fontSize: fontVar(12.5), color: 'var(--color-status-red)' }}>{error}</span>}
      <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
        <Button variant="primary" size="md" loading={busy} disabled={needsConfirm} onClick={() => void start()}>Start sharing</Button>
      </div>
    </div>
  );
}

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
 * from the Sharing chip. It shows one of three states: the share server is not set up, a new share
 * (mode, tools, duration), or the live share (link, PIN, viewers, time left, change, stop). While it
 * is open it reads the share again every 5 s, besides the `share:changed` events.
 */
export function ShareThreadModal({ tab, onClose }: { tab: Terminal; onClose: () => void }) {
  const isMobile = useIsMobile();
  const share = useShares((s) => s.live[tab.id] ?? null);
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
        ) : share ? (
          <ActiveShare key={share.id} tab={tab} share={share} />
        ) : loadError && !settings ? (
          <span role="alert" style={{ ...body, color: 'var(--color-status-red)' }}>Could not read the sharing settings. {loadError}</span>
        ) : settings && !settings.configured ? (
          <NotConfigured onClose={onClose} />
        ) : settings ? (
          <NewShare tab={tab} settings={settings} />
        ) : null}
      </div>
    </Modal>
  );
}
