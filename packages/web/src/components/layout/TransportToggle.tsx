import { HEADER_BOX, HEADER_INNER, HEADER_PAD } from './headerButton';
import { useEffect, useState } from 'react';
import { useTabs, findTerminal } from '../../stores/tabs';
import { useThreadStatus } from '../../stores/threadStatus';
import { api } from '../../api/client';
import type { Terminal } from '../../api/types';
import { can } from '../../lib/profile';
import { ConfirmModal } from '../common/ConfirmModal';
import { fontVar } from '../../lib/fontSize';
import { hasModeSwitch } from '../../lib/harnessFeatures';
import { useAccounts, prettyAccountBlock } from '../../stores/accounts';

/**
 * CLI ⇄ Pretty transport switch for a running claude-code/codex thread. This is the ONLY
 * render switch (the frontend-only View/Terminal `ModeToggle` was removed): it changes the
 * thread's actual backend transport — killing the current process and re-spawning it RESUMING
 * its conversation in the other transport (`config.transport` structured ↔ absent).
 *
 * Disabled (dimmed, with a tooltip) in three cases: on an account that cannot run in Pretty (an added
 * Codex account), until the thread has captured an `external_id` (a brand-new thread has no session
 * to resume yet), and WHILE A TURN IS IN FLIGHT — switching
 * mid-turn kills the process out from under a streaming/compacting response and strands it, so
 * you can only switch between turns. The whole control greys out when it can't switch, so its
 * unavailability reads at a glance rather than only on hover. Renders nothing for non-AI tabs.
 */
/**
 * The CLI ⇄ Pretty switch for one thread, shared by this control, the phone's thread menu and the
 * Pretty hint (2026-11-06). `applies` is false for a thread with no second mode. A thread that is
 * working can still switch: `request` asks first ("Stop this turn and restart in Pretty?") and then
 * switches with force; render `confirmUi` wherever `request` is used, and `errorNotice` (or `error`) so a failed switch says why.
 */
export function useTransportSwitch(terminalId: string | null | undefined, given?: Terminal) {
  // The store's row when it has one (it updates live), else the row the caller holds.
  const stored = useTabs((s) => (terminalId ? findTerminal(s.byProject, terminalId) : undefined));
  const tab = stored ?? given;
  const threadStatus = useThreadStatus((s) => (terminalId ? s.byTerminal[terminalId]?.threadStatus : undefined));
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState<'cli' | 'pretty' | null>(null);
  // Why the last switch did not go through (the daemon's own words), until the next try. Never swallowed.
  const [error, setError] = useState<string | null>(null);
  const applies = !!terminalId && !!tab && hasModeSwitch(tab.type);
  const current: 'cli' | 'pretty' = (tab?.config as { transport?: string } | undefined)?.transport === 'structured' ? 'pretty' : 'cli';
  // A turn is in flight when the CLI is starting or actively working (this also covers a native
  // compaction, which the StatusService reports as working).
  const midTurn = threadStatus === 'working' || threadStatus === 'starting';
  // The reason belongs to that thread in that mode: another thread in this pane, or a switch that worked (here, in the header
  // toggle or the phone menu), makes it old news.
  useEffect(() => { setError(null); }, [terminalId, current]);
  // The account of the thread cannot run in Pretty (an added Codex account): the switch is off and says so.
  const accountsView = useAccounts((s) => s.view);
  const accountBlock = applies && current === 'cli' ? prettyAccountBlock(accountsView, tab) : null;
  const canSwitch = applies && !!tab?.externalId && !busy && !accountBlock;
  const tip = !tab?.externalId ? 'Send a message first to enable switching' : accountBlock ?? undefined;
  /** Resolves with the reason when the switch did not go through, else null. */
  async function switchTo(target: 'cli' | 'pretty', force = false): Promise<string | null> {
    if (busy || !tab || target === current || !canSwitch) return null;
    setBusy(true);
    setError(null);
    try {
      const transport = target === 'pretty' ? 'structured' : 'pty';
      await (force ? api.switchTransport(terminalId!, transport, { force: true }) : api.switchTransport(terminalId!, transport));
      await useTabs.getState().loadTabs(tab.sessionId);
      return null;
    } catch (e) {
      // A 409 (no session, busy) leaves the thread as it was; the control re-enables and the reason is kept for the caller.
      const why = e instanceof Error && e.message ? e.message.replace(/^.*? failed: \d+ — /, '') : 'The thread could not be switched.';
      setError(why);
      return why;
    } finally {
      setBusy(false);
    }
  }
  /** Switch, asking first when the thread is mid-turn. Resolves with the reason if an immediate switch failed. */
  function request(target: 'cli' | 'pretty'): Promise<string | null> {
    if (!canSwitch || target === current) return Promise.resolve(null);
    if (midTurn) { setAsking(target); return Promise.resolve(null); }
    return switchTo(target);
  }
  const name = (m: 'cli' | 'pretty') => (m === 'pretty' ? 'Pretty' : 'CLI');
  // Why the switch failed, for a control with no room of its own for it. The composer shows `error` in its own line instead.
  const errorNotice = error ? (
    <ConfirmModal open notice title={`Could not switch to ${name(current === 'cli' ? 'pretty' : 'cli')}`} message={error} confirmLabel="OK" onConfirm={() => setError(null)} onCancel={() => setError(null)} />
  ) : null;
  const confirmUi = (
    <ConfirmModal
      open={!!asking}
      title={asking ? `Switch to ${name(asking)} now?` : ''}
      message={'This thread is working. Switching stops the current turn and restarts the thread in '
        + `${asking ? name(asking) : ''}, carrying on the same conversation. What it was in the middle of will not finish.`}
      confirmLabel="Stop and switch"
      onConfirm={() => { const t = asking; setAsking(null); if (t) void switchTo(t, true); }}
      onCancel={() => setAsking(null)}
    />
  );
  return { applies, tab, current, canSwitch, busy, tip, accountBlock, midTurn, switchTo, request, confirmUi, errorNotice, error, clearError: () => setError(null) };
}

export function TransportToggle({ terminalId, floating = false }: { terminalId: string | null | undefined; floating?: boolean }) {
  const { applies, tab, current, canSwitch, busy, tip, request, confirmUi, errorNotice } = useTransportSwitch(terminalId);
  // The Pretty <-> CLI switch is a CLI feature (lib/profile.ts 'threads.cli'); the daemon refuses the switch too.
  if (!applies || !tab || !can('threads.cli')) return null;

  const dim = floating ? { w: 46, h: 32, radius: 'var(--radius-md)', pad: 3, font: 11 } : { w: 40, h: HEADER_INNER, radius: 'var(--radius-sm)', pad: HEADER_PAD, font: 11 };
  const opts: ['cli' | 'pretty', string][] = [['cli', 'CLI'], ['pretty', 'Pretty']];

  return (
    <>
    {confirmUi}
    {errorNotice}
    <div
      role="group"
      aria-label="Transport"
      title={tip}
      style={{
        display: 'flex', gap: 2, padding: dim.pad,
        ...(floating ? { borderRadius: 'var(--radius-lg)', background: 'color-mix(in srgb, var(--color-pane) 55%, transparent)', border: '1px solid color-mix(in srgb, var(--color-text-emphasis) 10%, transparent)' } : HEADER_BOX),
        // Grey the whole control whenever switching is unavailable (no session yet, or a switch
        // in flight). Mid-turn it stays live and asks first (useTransportSwitch.request).
        opacity: busy || !canSwitch ? 0.45 : 1,
        transition: 'opacity .12s ease',
        ...(floating ? { backdropFilter: 'blur(8px)', WebkitBackdropFilter: 'blur(8px)', boxShadow: '0 6px 18px -8px var(--color-shadow)' } : {}),
      }}
    >
      {opts.map(([m, label]) => {
        const on = current === m;
        // The active segment is a non-actionable indicator; the OTHER is the switch action,
        // disabled until a session exists to resume into.
        const disabled = busy || (!on && !canSwitch);
        return (
          <button
            key={m}
            type="button"
            aria-pressed={on}
            disabled={disabled}
            title={!on ? tip : undefined}
            onClick={() => request(m)}
            style={{
              display: 'flex', alignItems: 'center', justifyContent: 'center',
              minWidth: dim.w, height: dim.h, padding: '0 8px', borderRadius: dim.radius, border: 'none',
              font: `600 ${fontVar(dim.font)} var(--font-mono, monospace)`, letterSpacing: '0.4px',
              cursor: disabled ? (on ? 'default' : 'not-allowed') : 'pointer',
              background: on ? (floating ? 'color-mix(in srgb, var(--color-text-emphasis) 14%, transparent)' : 'var(--color-hover)') : 'transparent',
              color: on ? 'var(--color-text-primary)' : 'var(--color-text-secondary)',
              transition: 'background .12s ease, color .12s ease',
            }}
          >
            {label}
          </button>
        );
      })}
    </div>
    </>
  );
}
