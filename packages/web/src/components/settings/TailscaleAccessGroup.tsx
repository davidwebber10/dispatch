import { useEffect, useRef, useState } from 'react';
import { Warning } from '@phosphor-icons/react';
import { api, ApiError, type TailscaleAccessState, type TailscaleMode } from '../../api/client';
import { Segmented } from '../common/Segmented';
import { SettingsGroup, SettingsRow, Toggle, noteText } from './ui';

/**
 * Settings → Devices & access → Tailscale (security review 1 of the Tailscale fix, the owner's decision of
 * 2026-12-10): the switch for the credential-free Tailscale path. Off by default. On, it lets each untagged
 * device of the owner's Tailscale account in with no sign-in: through `tailscale serve` https only (`serve`), or on
 * every tailnet address (`direct`, plain http too).
 *
 * The page offers a wider value only to a caller with a credential or to this computer (`mayWiden`, the daemon
 * checks). That is a rule of the page, not a security boundary: a caller that the path lets in has owner power.
 * Turning it off, or a narrower value, is always offered, also while Tailscale does not run (review 2, finding 2).
 */
export const TS_LABEL = 'Let my Tailscale devices in without sign-in';
export const TS_HINT_OFF = 'Each device signs in one time with a code, and you can revoke it.';
export const TS_HINT_ON = 'Each device of your Tailscale account with no tag gets full access. It is not in the list, and a revoke does not stop it. Remove a device from your tailnet to stop it.';
export const TS_NO_WIDEN = 'Change this on the Mac, or on a device that signed in with a code.';
export const TS_NOT_RUNNING = 'Tailscale is not running on this computer.';
export const TS_NOT_RUNNING_ON = 'Tailscale is not running on this computer. Turn this off to keep it closed when Tailscale starts again.';
export const TS_SAVE_FAILED = 'Could not change this. Try again.';
export const TS_FUNNEL_ONLY = 'tailscale serve is public here (Funnel), so it does not count.';
/** The selector's hint in the clash state. The full sentence is the warning under the card: it shows one time. */
export const TS_CLASH_HINT = 'No https address counts yet. See the warning below.';
export const tsClashLine = (port: number) => `Dispatch cannot tell tailscale serve from a direct request when both use port ${port}. Use another https port for tailscale serve.`;

const RANK: Record<TailscaleMode, number> = { off: 0, serve: 1, direct: 2 };

/** The address lookup of the page (`/api/access/addresses`): still running, answered, or failed. */
export type AddressLookup = 'pending' | 'ok' | 'failed';

const mono: React.CSSProperties = { display: 'block', marginTop: 2, fontFamily: 'var(--font-mono)', overflowWrap: 'anywhere', color: 'var(--color-text-secondary)' };

function WarningLine({ testId, children }: { testId: string; children: React.ReactNode }) {
  return (
    <span data-testid={testId} style={{ display: 'flex', alignItems: 'flex-start', gap: 6 }}>
      <Warning size={14} weight="bold" aria-hidden style={{ color: 'var(--color-status-yellow)', flexShrink: 0, marginTop: 2 }} />
      <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{children}</span>
    </span>
  );
}

export function TailscaleAccessGroup({ httpsOrigin, tcpForward, lookup = 'ok', onModeChange, funnelOrigin = false, serveClash = [] }: {
  /** The first `tailscale serve` https origin that leads to this daemon, or null. */
  httpsOrigin: string | null;
  /** A serve origin leads to this daemon but Funnel makes it public (review 4, I-1): it never counts. */
  funnelOrigin?: boolean;
  /** Serve https ports that are also the daemon's own port (review 4, A-1): they never count. */
  serveClash?: number[];
  /** Tailnet ports that `tailscale serve --tcp` forwards raw to the daemon. */
  tcpForward: number[];
  /** Until the lookup answers, the switch stays off-limits: it must not pick the wide value by timing (finding 6). */
  lookup?: AddressLookup;
  /** The saved value, for other parts of the page (the device list's note). */
  onModeChange?: (mode: TailscaleMode) => void;
}) {
  const [state, setState] = useState<TailscaleAccessState | null>(null);
  const [missing, setMissing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A change in flight, and a narrower value pressed meanwhile (security review 3, I1): it is sent next, never lost.
  const busy = useRef(false);
  const queued = useRef<TailscaleMode | null>(null);

  useEffect(() => {
    let on = true;
    api.getTailscaleAccess()
      .then((s) => { if (on) setState(s); })
      .catch(() => { if (on) setMissing(true); }); // an older daemon, or a hosted box: no group
    return () => { on = false; };
  }, []);

  const mode = state?.mode;
  useEffect(() => { if (mode) onModeChange?.(mode); }, [mode, onModeChange]);

  if (missing || !state) return null;
  const { mayWiden, running } = state;
  const isOn = state.mode !== 'off';
  const mayPick = (m: TailscaleMode) => mayWiden || RANK[m] <= RANK[state.mode];
  // On: https only, unless the lookup answered and found no https address. A failed lookup picks the narrow value.
  // A serve origin that does not count (Funnel, or a port clash) still means the owner chose serve: never pick the wide
  // plain-http value by itself then (review 4, I-1). The hint says why nobody comes in yet.
  const unusableServe = funnelOrigin || serveClash.length > 0;
  const onValue: TailscaleMode = lookup === 'ok' && !httpsOrigin && !unusableServe ? 'direct' : 'serve';

  async function change(next: TailscaleMode) {
    if (!state || next === state.mode) return;
    if (busy.current) {
      // While a change is saved, only a narrower value is taken (off, or https only from all addresses); it goes next.
      if (RANK[next] < RANK[state.mode]) { queued.current = next; setState({ ...state, mode: next }); }
      return;
    }
    busy.current = true;
    setError(null);
    let known = state;
    let target: TailscaleMode | null = next;
    setState({ ...known, mode: next }); // optimistic
    while (target) {
      try {
        const r = await api.setTailscaleAccess(target);
        known = { ...known, mode: r.mode, mayWiden: r.mayWiden };
        // Read the queue now (review 4, E-4): React may run the updater after the loop has cleared it.
        const shown = queued.current ?? r.mode;
        setState((s) => (s ? { ...s, mode: shown, mayWiden: r.mayWiden } : s));
      } catch (e) {
        setError(e instanceof ApiError && e.status === 403 ? TS_NO_WIDEN : TS_SAVE_FAILED);
        // The daemon may have saved it, or the time limit dropped the answer (findings 7 and I1): show what it says.
        // The re-read has the same time limit (review 4, E-5). If it fails too, the error line stays and a queued
        // narrower press is still sent below: narrowing is always safe to send.
        try { known = await api.getTailscaleAccess(10_000); } catch { /* keep the last known value */ }
        const pending = queued.current;
        setState(pending ? { ...known, mode: pending } : known);
      }
      target = queued.current;
      queued.current = null;
    }
    busy.current = false;
  }

  // Off is always offered. On needs Tailscale, the answer of the lookup, and a caller that may widen.
  // Not disabled while a change is saved: a disabled control drops the keyboard focus. `change` takes only a narrower
  // value meanwhile, and sends it next.
  const toggleBlocked = !isOn && (!running || lookup === 'pending' || !mayPick(onValue));
  const reason = running && !isOn && !mayWiden ? TS_NO_WIDEN : null;
  const hint = !running && !isOn ? TS_NOT_RUNNING : isOn ? TS_HINT_ON : TS_HINT_OFF;

  const warnings: React.ReactNode[] = [];
  if (running && tcpForward.length > 0) {
    warnings.push(<WarningLine key="tcp" testId="tailscale-tcp-warning">{`tailscale serve --tcp sends port ${tcpForward.join(', ')} straight to Dispatch. A device there counts as this computer, whatever this switch says. Remove that forward, or use https.`}</WarningLine>);
  }
  for (const h of state.allowedTailnetHosts ?? []) {
    warnings.push(<WarningLine key={`host-${h}`} testId="tailscale-host-warning">{`${h} is in your allowed hosts. Requests to it get in without sign-in in every position of this switch. Remove it with dispatch access remove-host ${h}.`}</WarningLine>);
  }
  for (const p of running ? serveClash : []) {
    warnings.push(<WarningLine key={`clash-${p}`} testId="tailscale-clash-warning">{tsClashLine(p)}</WarningLine>);
  }
  if (running && state.userspace) {
    warnings.push(<WarningLine key="userspace" testId="tailscale-userspace-warning">Tailscale uses userspace networking on this computer. A Tailscale device then reaches Dispatch from this computer's own address and can count as this computer, whatever this switch says.</WarningLine>);
  }

  const serveHint = httpsOrigin
    ? <>Recommended. Devices come in at<span data-testid="tailscale-https-origin" style={mono}>{httpsOrigin}</span></>
    : lookup === 'failed' ? 'Recommended. Through tailscale serve, over https.'
    : funnelOrigin ? TS_FUNNEL_ONLY
    : serveClash.length > 0 ? TS_CLASH_HINT
    : 'No https address. Run tailscale serve for this port.';

  return (
    <SettingsGroup title="Tailscale" footer={warnings.length ? <span style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>{warnings}</span> : undefined}>
      <SettingsRow
        label={TS_LABEL}
        hint={hint}
        control={<Toggle on={isOn} label={TS_LABEL} disabled={toggleBlocked}
          onClick={() => void change(isOn ? 'off' : onValue)} />}
      >
        {(reason || error || (!running && isOn)) && (
          <div role={error ? 'alert' : undefined} data-testid="tailscale-reason"
            style={{ ...noteText, color: error ? 'var(--color-status-red)' : 'var(--color-text-tertiary)' }}>
            {error ?? reason ?? TS_NOT_RUNNING_ON}
          </div>
        )}
      </SettingsRow>
      {isOn && (
        <SettingsRow label="Addresses" hint="Which addresses let a device in without sign-in.">
          <Segmented
            ariaLabel="Addresses"
            value={state.mode}
            onChange={(v) => void change(v as TailscaleMode)}
            options={[
              { value: 'serve', label: 'https only', hint: serveHint, disabled: !mayPick('serve') },
              { value: 'direct', label: 'All Tailscale addresses', hint: 'Also plain http. On a network that you do not trust, a page can act as you.', disabled: !mayPick('direct') },
            ]}
          />
        </SettingsRow>
      )}
    </SettingsGroup>
  );
}
