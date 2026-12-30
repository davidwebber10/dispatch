import { MenuBadgeCount } from '../../plugins/menuBadge';
import { useContributions, type InspectorTabCtx, type MenuBadge } from '../../plugins/registry';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Terminal } from '../../api/types';
import { api } from '../../api/client';
import { useTabs } from '../../stores/tabs';
import { useSettings } from '../../stores/settings';
import { useGroups } from '../panes/store';
import { useHint } from '../../stores/hint';
import { useSecrets } from '../../stores/secrets';
import { canReceiveAlerts, ensurePushEnrolled } from '../../lib/push';
import { copyText } from '../../lib/clipboard';
import { THREAD_TYPES, AGENT_TYPES } from '../../lib/harnesses';
import { ConfirmModal } from '../common/ConfirmModal';
import { RenameThreadModal } from './RenameThreadModal';
import { AutoArchiveModal } from './AutoArchiveModal';
import { SIZES, FlyOut, MenuRow, MenuTiles, moveFocus, rule, captionBase, type Density } from './menuParts';
import { AccountSwitchModal } from '../common/AccountSwitchModal';
import { useAccounts, accountProviderOf } from '../../stores/accounts';
import { NewThreadModal } from './NewThreadModal';
import { Modal } from '../common/Modal';
import { DetailsPane } from '../inspector/DetailsPane';
import { WhyPanel } from '../inspector/WhyPanel';
import { ShareThreadModal } from '../share/ShareThreadModal';
import { useIsMobile } from '../../hooks/useIsMobile';
import { pluginIcon } from '../../plugins/sdk';
import {
  PencilSimple, GitBranch, ArrowsLeftRight, UserSwitch, Bell, BellSlash, Info, Copy, ArrowClockwise, ArrowCounterClockwise,
  Timer, Archive, PushPinSlash, Key, Question, DownloadSimple, ShareNetwork, EyeSlash, ArrowsSplit,
} from '@phosphor-icons/react';
import { can } from '../../lib/profile';
import type { Icon } from '@phosphor-icons/react';
import { fontVar } from '../../lib/fontSize';
import { ToolCallsRender, usePreloadToolCallsToggle } from '../tabs/chat/ToolCallsToggleLazy';
import { featuresOf, isAgentType } from '../../lib/harnessFeatures';


export type ThreadMenuAt = { tab: Terminal; x: number; y: number };
/** A plugin row the caller adds (the phone's thread header: plugins' right-column tabs). */
export type ThreadMenuPluginRow = { key: string; label: string; icon: Icon; onPick: (tab: Terminal) => void; badge?: MenuBadge<InspectorTabCtx> };

// Every agent thread has a conversation to download, to hand off ("Hand off to", 2026-11-28) and to
// share live (Pretty and CLI); a shell has none. What else a row needs is its harness's features
// (lib/harnessFeatures.ts), never its name: Branch, Account, the Doppler token.

/**
 * A thread row's options menu (the ⋯ button, right-click, long-press) and the dialogs it
 * opens: details, rename, auto-archive, archive. Shared by the project view (ProjectCard) and the
 * phone's cross-project Threads list, so both offer the same actions. Stays mounted while
 * `at` is null so a dialog opened from the menu outlives the menu itself.
 */
/** `leadView`: rows shown first in the View group (the thread header's CLI ⇄ Pretty
 *  switch); each closes the menu itself, through the `close` it is given. `pluginRows`: plugin rows
 *  the caller adds (its right-column tabs), listed with the registry's own thread-menu items.
 *  The rows are grouped (2026-11-07): a grid of the four most used actions, View, Plugins, a closed
 *  More for the maintenance actions, then Archive. The phone shows them in a sheet, the desktop in a
 *  fly-out at the click; the body is the same. */
export function ThreadMenu({ at, onClose, onBranched, leadView, pluginRows, inline = false }: {
  at: ThreadMenuAt | null; onClose: () => void; onBranched: (thread: Terminal) => void;
  /** The menu's tiles and rows drawn in place, with no fly-out or sheet: the desktop right column (2026-11-13). */
  inline?: boolean;
  leadView?: (close: () => void, rowStyle: React.CSSProperties) => React.ReactNode;
  pluginRows?: ThreadMenuPluginRow[];
}) {
  const [archiveTarget, setArchiveTarget] = useState<Terminal | null>(null);
  const [renameTarget, setRenameTarget] = useState<Terminal | null>(null);
  const [autoArchiveTarget, setAutoArchiveTarget] = useState<Terminal | null>(null);
  const [detailsTarget, setDetailsTarget] = useState<Terminal | null>(null);
  const [accountTarget, setAccountTarget] = useState<Terminal | null>(null);
  const [handoffTarget, setHandoffTarget] = useState<Terminal | null>(null);
  // The "Why is this thread in this state?" panel (W2-G).
  const [whyTarget, setWhyTarget] = useState<Terminal | null>(null);
  // "Share…": a live link to this thread (share a thread live, spec 2026-12-01).
  const [shareTarget, setShareTarget] = useState<Terminal | null>(null);
  const isMobile = useIsMobile();
  // Items plugins added (docs/superpowers/specs/2026-11-07-plugins-design.md, section 2.3).
  const pluginItems = useContributions('threadMenu');
  // The Doppler token switch exists only when the owner chose "only threads that I turn on" (W1-C).
  const tokenOptIn = useSecrets((s) => !!s.status?.connected && s.status?.tokenScope === 'opted-in');
  const menuOpen = !!at;
  // The split-view group this thread is a window of ("Ungroup Window", owner 2026-12-30). A phone shows no groups.
  const multiPane = useSettings((s) => s.multiPane);
  const groupId = useGroups((s) => { const g = at ? s.tabGroup[at.tab.id] : undefined; return g && s.groups[g] ? g : null; });
  // No secrets call where Doppler is hidden (lib/profile.ts): the business workspace has none.
  useEffect(() => { if (menuOpen && can('settings.secrets')) void useSecrets.getState().loadScope(); }, [menuOpen]);
  // A Grok or Antigravity thread needs the account lists to know whether "Switch account…" applies.
  const menuProvider = at ? accountProviderOf(at.tab.type) : null;
  useEffect(() => { if (menuProvider === 'grok' || menuProvider === 'agy') void useAccounts.getState().load(); }, [menuProvider]);
  // Off the record (memory spec 2026-11-17, 5.3): the thread saves nothing to memory, and its words stay
  // out of conversation search. Read when the menu opens for an agent thread.
  const [offRecord, setOffRecordState] = useState<{ id: string; on: boolean; logEvents: number } | null>(null);
  // Going off the record erases what the log kept of the thread: asked first when there is something to erase.
  const [offRecordConfirm, setOffRecordConfirm] = useState<{ tab: Terminal; events: number } | null>(null);
  const memoryThread = at && can('memory') && AGENT_TYPES.includes(at.tab.type) ? at.tab.id : null;
  useEffect(() => {
    if (!memoryThread) return;
    let live = true;
    Promise.resolve().then(() => api.memoryThread(memoryThread)).then((r) => { if (live) setOffRecordState({ id: memoryThread, on: r.offRecord, logEvents: r.logEvents ?? 0 }); }).catch(() => {});
    return () => { live = false; };
  }, [memoryThread]);
  function toggleOffRecord(tab: Terminal) {
    const on = !(offRecord?.id === tab.id && offRecord.on);
    const events = offRecord?.id === tab.id ? offRecord.logEvents : 0;
    if (on && events > 0) { setOffRecordConfirm({ tab, events }); return; }
    void setOffRecord(tab, on);
  }
  async function setOffRecord(tab: Terminal, on: boolean) {
    try { await api.memorySetOffRecord(tab.id, on); setOffRecordState({ id: tab.id, on, logEvents: on ? 0 : (offRecord?.id === tab.id ? offRecord.logEvents : 0) }); }
    catch { useHint.getState().show('Could not change "Off the record". Try again.'); }
  }

  async function archive(tab: Terminal) {
    setArchiveTarget(null);
    await useTabs.getState().archive(tab.id); // optimistic (W2-I): the row goes at once; a failure puts it back with a hint
  }

  async function branch(tab: Terminal) {
    try {
      const t = await api.branchTerminal(tab.id);
      await useTabs.getState().loadTabs(tab.sessionId);
      useTabs.getState().markLoading(t.id);
      onBranched(t);
    } catch { /* e.g. 422 if the thread hasn't started a session yet */ }
  }

  /** The handoff made its new thread (the dialog loaded the tabs already): show it, the way Branch does. */
  async function handedOff(id: string) {
    setHandoffTarget(null);
    try { onBranched(await api.getTerminal(id)); } catch { /* the thread is in the list; nothing to open */ }
  }

  async function toggleAlerts(tab: Terminal) {
    const on = !(tab.config as { alertsEnabled?: boolean })?.alertsEnabled;
    if (on) { const err = await ensurePushEnrolled(); if (err) { useHint.getState().show(err); return; } }
    void useTabs.getState().setAlertsEnabled(tab.id, on);
  }

  function reload(tab: Terminal) {
    useTabs.getState().markLoading(tab.id);
    void api.relaunchTerminal(tab.id).catch(() => { /* surfaced via connection state */ });
  }

  /** "Download thread" (owner, 2026-11-13): the whole conversation as one file, to paste into another model. */
  async function downloadThread(tab: Terminal) {
    useHint.getState().show('Downloading thread…');
    try { await api.exportThread(tab.id); } catch { useHint.getState().show('Could not download the thread'); }
  }

  /** The id another thread can take straight into read_thread or message_thread (2026-11-06). */
  async function copyId(tab: Terminal) {
    try { await copyText(tab.id); useHint.getState().show('Thread ID copied'); } catch { useHint.getState().show('Could not copy the thread ID'); }
  }

  /** Clear a stuck working / needs-input / error status (and any spinner) back to idle. */
  async function resetStatus(tab: Terminal) {
    useTabs.getState().clearLoading(tab.id);
    try { await api.resetTerminalStatus(tab.id); await useTabs.getState().loadTabs(tab.sessionId); } catch { /* surfaced via connection state */ }
  }

  /** Turn the Doppler token on or off for this thread's shell. It applies at the thread's next start. */
  async function toggleSecretsEnv(tab: Terminal) {
    const on = !secretsEnvOn(tab);
    try {
      await api.setThreadSecretsEnv(tab.id, on);
      await useTabs.getState().loadTabs(tab.sessionId);
      useHint.getState().show(on ? 'Doppler token on for this thread. Reload the thread to apply it.' : 'Doppler token off for this thread. Reload the thread to apply it.');
    } catch { useHint.getState().show('Could not change the Doppler token switch'); }
  }

  usePreloadToolCallsToggle();
  const pick = (fn: (tab: Terminal) => void) => () => { if (!at) return; const t = at.tab; onClose(); fn(t); };

  const isThread = (t: Terminal) => THREAD_TYPES.includes(t.type);
  // "Switch account…" reads the provider table (plan 2026-12-08). Claude Code and Codex keep it as
  // before; a Grok or Antigravity thread shows it when the daemon sent that provider's list and the
  // list holds an added account (an older daemon sends none; with only the CLI login there is no switch).
  const accountsView = useAccounts((s) => s.view);
  const hasAccount = (t: Terminal) => {
    if (!featuresOf(t.type).accounts) return false;
    const p = accountProviderOf(t.type);
    if (p === 'claude' || p === 'codex') return true;
    return !!p && (accountsView?.[p]?.length ?? 0) > 1;
  };
  const secretsEnvOn = (t: Terminal) => (t.config as { secretsEnv?: boolean })?.secretsEnv === true;
  // A harness whose Pretty threads share one process (Codex's app-server) has no per-thread environment there.
  const canTakeToken = (t: Terminal) => !(featuresOf(t.type).sharedPrettyProcess && (t.config as { transport?: string })?.transport === 'structured');
  const alertsOn = (t: Terminal) => !!(t.config as { alertsEnabled?: boolean })?.alertsEnabled;

  const density: Density = isMobile ? 'sheet' : 'popover';
  const z = SIZES[density];

  const row = (key: string, Glyph: Icon, label: string, onClick: () => void, hint?: string, extra: React.CSSProperties = {}, trailing?: React.ReactNode) => (
    <MenuRow key={key} z={z} id={`thread-menu-hint-${key}`} Glyph={Glyph} label={label} onClick={onClick} hint={hint} extra={extra} trailing={trailing} />
  );

  /** The menu's groups (2026-11-07), the same in both shells: it was 15 equal-weight rows with no way
   *  to tell what mattered. The phone sheet got these first; the desktop fly-out shows them too. */
  const body = (at: ThreadMenuAt) => {
    const t = at.tab;
    // The four most used: Rename and Branch (what you do to a thread), Account (the answer to a usage
    // limit), Alerts (on/off at a glance, also from the Threads list, where no bell shows).
    const tiles: { key: string; Glyph: Icon; label: string; name: string; onClick: () => void; pressed?: boolean }[] = [
      { key: 'rename', Glyph: PencilSimple, label: 'Rename', name: t.type === 'file' ? 'Rename file' : 'Rename thread', onClick: pick(setRenameTarget) },
      ...(featuresOf(t.type).branch && can('threads.git') ? [{ key: 'branch', Glyph: GitBranch, label: 'Branch', name: 'Branch thread', onClick: pick((x) => void branch(x)) }] : []),
      ...(isAgentType(t.type) && can('threads.git') ? [{ key: 'handoff', Glyph: ArrowsLeftRight, label: 'Hand off', name: 'Hand off to…', onClick: pick(setHandoffTarget) }] : []),
      ...(hasAccount(t) ? [{ key: 'account', Glyph: UserSwitch, label: 'Account', name: 'Switch account…', onClick: pick(setAccountTarget) }] : []),
      ...(isAgentType(t.type) && canReceiveAlerts()
        ? [{ key: 'alerts', Glyph: alertsOn(t) ? Bell : BellSlash, label: 'Alerts', name: alertsOn(t) ? 'Disable alerts' : 'Enable alerts', pressed: alertsOn(t), onClick: pick((x) => void toggleAlerts(x)) }]
        : []),
    ];
    const plugins = [
      ...(pluginRows ?? []).map((p) => row(`tab-${p.key}`, p.icon, p.label, pick(p.onPick), undefined, {}, p.badge ? <MenuBadgeCount badge={p.badge} ctx={{ terminalId: t.id, sessionId: t.sessionId ?? null }} /> : undefined)),
      ...pluginItems.filter((p) => !p.when || p.when({ tab: t }))
        .map((p) => row(`item-${p.plugin}-${p.id}`, pluginIcon(p.icon), p.label, pick((x) => p.onPick({ tab: x })), undefined, {}, p.badge ? <MenuBadgeCount badge={p.badge} ctx={{ tab: t }} /> : undefined)),
    ];
    // Desktop shows Thread details in its right-hand panel; a phone has no panel.
    // Not in place: that menu is inside Thread details already (the right column, the phone's details sheet).
    const details = isMobile && isThread(t) && !inline;
    // A Pretty thread's tool calls: shown or hidden for this thread (lib/toolCallsMode.ts).
    const toolCalls = isThread(t) && (t.config as { transport?: string })?.transport === 'structured'
      ? <ToolCallsRender key="tool-calls" threadId={t.id}>{(a) => <MenuRow z={z} id="thread-menu-hint-tool-calls" Glyph={a.Icon} label={a.label} hint={a.hint} onClick={() => { a.toggle(); if (!inline) onClose(); }} />}</ToolCallsRender>
      : null;
    const hasView = !!leadView || details || !!toolCalls;
    const caption = { ...captionBase, ...z.caption };
    // Up to five tiles in one row (Hand off made the fifth, 2026-11-28); fewer keep four columns.
    const tilesNode = <MenuTiles z={z} tiles={tiles} columns={Math.min(5, Math.max(4, tiles.length))} />;
    const listNode = (
      <>
        {/* On a phone the caller's rows and Thread details are the first rows of the list, not a section
            (owner, 2026-11-13). The desktop keeps its View label over the caller's rows. */}
        {hasView && (isMobile ? (
          <>
            {leadView?.(onClose, z.row)}
            {details && row('details', Info, 'Thread details', pick(setDetailsTarget))}
            {toolCalls}
          </>
        ) : (
          <div role="group" aria-label="View" style={{ display: 'flex', flexDirection: 'column' }}>
            <div aria-hidden style={caption}>View</div>
            {leadView?.(onClose, z.row)}
            {details && row('details', Info, 'Thread details', pick(setDetailsTarget))}
            {toolCalls}
          </div>
        ))}
        {plugins.length > 0 && can('settings.plugins') && (
          <div role="group" aria-label="Plugins" style={{ display: 'flex', flexDirection: 'column' }}>
            <div aria-hidden style={caption}>Plugins</div>
            {plugins}
          </div>
        )}
        {isThread(t) && (
          <>
            {/* No More fold (owner, 2026-11-13: "it should just show the options"). */}
            {rule}
              <div style={{ display: 'flex', flexDirection: 'column' }}>
                {isAgentType(t.type) && can('share') && row('share', ShareNetwork, 'Share…', pick(setShareTarget), 'A live link someone else can watch')}
                {isAgentType(t.type) && row('download', DownloadSimple, 'Download thread', pick((x) => void downloadThread(x)), 'The whole conversation as a Markdown file')}
                {row('copy', Copy, 'Copy thread ID', pick((x) => void copyId(x)), 'Lets another thread read or message this one')}
                {row('reload', ArrowClockwise, 'Reload thread', pick(reload), 'Reconnect to the thread')}
                {row('reset', ArrowCounterClockwise, 'Reset status', pick((x) => void resetStatus(x)), 'Clear a stuck Working or Needs-you state')}
                {row('why', Question, 'Why is this thread in this state?', pick(setWhyTarget), 'Explains the status and lists the last events')}
                {row('auto-archive', Timer, 'Auto-archive…', pick(setAutoArchiveTarget), 'Archive the thread on its own after a set time')}
                {offRecord?.id === t.id && (
                  <button key="off-record" type="button" role="switch" aria-checked={offRecord.on} aria-label="Off the record"
                    onClick={pick((x) => toggleOffRecord(x))} style={{ ...z.row, alignItems: 'flex-start' }}>
                    <EyeSlash size={z.icon} style={{ flexShrink: 0, marginTop: 1 }} />
                    <span style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0, flex: 1 }}>
                      <span>Off the record</span>
                      <span style={{ fontSize: fontVar(z.hint), color: 'var(--color-text-tertiary)' }}>This thread saves nothing to memory. Turning it on erases what memory kept of this thread.</span>
                    </span>
                    <span style={{ flexShrink: 0, fontSize: fontVar(z.hint), fontWeight: 600, color: offRecord.on ? 'var(--color-accent)' : 'var(--color-text-tertiary)' }}>{offRecord.on ? 'On' : 'Off'}</span>
                  </button>
                )}
                {tokenOptIn && canTakeToken(t) && can('settings.secrets') && (
                  <button key="secrets-env" type="button" role="switch" aria-checked={secretsEnvOn(t)} aria-label="Doppler token in this thread's shell"
                    onClick={pick((x) => void toggleSecretsEnv(x))} style={{ ...z.row, alignItems: 'flex-start' }}>
                    <Key size={z.icon} style={{ flexShrink: 0, marginTop: 1 }} />
                    <span style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0, flex: 1 }}>
                      <span>Doppler token in this thread's shell</span>
                      <span style={{ fontSize: fontVar(z.hint), color: 'var(--color-text-tertiary)' }}>Lets doppler run work here. Applies at the next start.</span>
                    </span>
                    <span style={{ flexShrink: 0, fontSize: fontVar(z.hint), fontWeight: 600, color: secretsEnvOn(t) ? 'var(--color-accent)' : 'var(--color-text-tertiary)' }}>{secretsEnvOn(t) ? 'On' : 'Off'}</span>
                  </button>
                )}
              </div>
          </>
        )}
        {rule}
        {t.type === 'file'
          ? row('unpin', PushPinSlash, 'Unpin', pick((x) => void archive(x)))
          : row('archive', Archive, 'Archive thread', pick(setArchiveTarget), undefined, { color: 'var(--color-status-red)' })}
      </>
    );
    // The one big button, above everything else. The right column draws this menu in place for good: not there.
    const ungroup = groupId && multiPane && !isMobile && !inline ? (
      <button type="button" onClick={pick((x) => useGroups.getState().removeFromGroup(groupId, x.id))}
        style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8, flexShrink: 0, height: 42, margin: '2px 2px 6px', cursor: 'pointer', borderRadius: 'var(--radius-md)', border: '1px solid color-mix(in srgb, var(--color-accent) 45%, transparent)', background: 'color-mix(in srgb, var(--color-accent) 12%, transparent)', color: 'var(--color-text-emphasis)', fontSize: fontVar(14), fontWeight: 600 }}>
        <ArrowsSplit size={18} color="var(--color-accent)" />Ungroup Window
      </button>
    ) : null;
    return { tiles: <>{ungroup}{tilesNode}</>, list: listNode };
  };

  return (
    <>
      {/* One body, three shells: in place (the desktop right column), on a phone the app's shared
          slide-up sheet, on desktop a fly-out at the click. */}
      {inline ? (at && (() => { const b = body(at); return (
        <div role="menu" aria-label="Thread options" data-testid="thread-menu-inline" onKeyDown={moveFocus} style={{ display: 'flex', flexDirection: 'column' }}>{b.tiles}{b.list}</div>
      ); })()) : isMobile ? (
        <Modal open={!!at} sheet title={at?.tab.label} onClose={onClose}>
          {/* A fixed height (owner, 2026-11-13): the sheet never reaches the top of the screen; the tiles
              stay at the top and the rows under them scroll. 78% of the screen less the sheet's header. */}
          {at && (() => { const b = body(at); return (
            <div role="menu" aria-label="Thread options" data-testid="thread-menu-sheet" onKeyDown={moveFocus}
              style={{ display: 'flex', flexDirection: 'column', height: 'calc(78dvh - 96px)', minHeight: 0 }}>
              <div style={{ flexShrink: 0 }}>{b.tiles}</div>
              <div data-testid="thread-menu-list" style={{ flex: 1, minHeight: 0, overflowY: 'auto', overscrollBehavior: 'contain', WebkitOverflowScrolling: 'touch', display: 'flex', flexDirection: 'column', paddingBottom: 4 }}>{b.list}</div>
            </div>
          ); })()}
        </Modal>
      ) : at && (() => { const b = body(at); return (
        <FlyOut key={`${at.tab.id}:${at.x}:${at.y}`} label="Thread options" x={at.x} y={at.y} onClose={onClose}>{b.tiles}{b.list}</FlyOut>
      ); })()}

      <ConfirmModal
        open={!!archiveTarget}
        title="Archive thread?"
        message={archiveTarget ? `“${archiveTarget.label}” will be archived. You can restore it later from the archive.` : ''}
        confirmLabel="Archive"
        danger
        onConfirm={() => { if (archiveTarget) void archive(archiveTarget); }}
        onCancel={() => setArchiveTarget(null)}
      />

      <ConfirmModal
        open={!!offRecordConfirm}
        title="Go off the record?"
        message={offRecordConfirm ? `Memory kept ${offRecordConfirm.events} ${offRecordConfirm.events === 1 ? 'event' : 'events'} of “${offRecordConfirm.tab.label}”. Off the record erases what memory kept of this thread. You cannot undo this.` : ''}
        confirmLabel="Erase and go off the record"
        danger
        onConfirm={() => { const c = offRecordConfirm; setOffRecordConfirm(null); if (c) void setOffRecord(c.tab, true); }}
        onCancel={() => setOffRecordConfirm(null)}
      />

      {renameTarget && (
        <RenameThreadModal terminalId={renameTarget.id} sessionId={renameTarget.sessionId} current={renameTarget.label} onClose={() => setRenameTarget(null)} />
      )}

      <Modal open={!!detailsTarget} sheet title="Thread details" onClose={() => setDetailsTarget(null)}>
        {detailsTarget && <DetailsPane projectId={detailsTarget.sessionId} terminalId={detailsTarget.id} />}
      </Modal>

      <Modal open={!!whyTarget} sheet title="Why is this thread in this state?" maxWidth={600} onClose={() => setWhyTarget(null)}>
        {whyTarget && <WhyPanel terminalId={whyTarget.id} sessionId={whyTarget.sessionId} onClose={() => setWhyTarget(null)} />}
      </Modal>

      {autoArchiveTarget && (
        <AutoArchiveModal tab={autoArchiveTarget} onClose={() => setAutoArchiveTarget(null)} />
      )}
      {handoffTarget && (
        // The New Thread dialog itself, in handoff mode (owner, 2026-11-28: pick the model, not only the harness).
        <NewThreadModal sessionId={handoffTarget.sessionId} handoff={handoffTarget} onClose={() => setHandoffTarget(null)} onCreated={(id) => void handedOff(id)} />
      )}
      {shareTarget && <ShareThreadModal tab={shareTarget} onClose={() => setShareTarget(null)} />}
      {accountTarget && (
        <AccountSwitchModal tab={accountTarget} onClose={() => setAccountTarget(null)} />
      )}
    </>
  );
}
