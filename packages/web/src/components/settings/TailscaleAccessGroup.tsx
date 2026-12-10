import { useEffect, useState } from 'react';
import { Warning } from '@phosphor-icons/react';
import { api, ApiError, type TailscaleMode } from '../../api/client';
import { Segmented } from '../common/Segmented';
import { SettingsGroup, SettingsRow, Toggle, noteText } from './ui';

/**
 * Settings → Devices & access → Tailscale (security review 1 of the Tailscale fix, the owner's decision of
 * 2026-12-10): the switch for the credential-free Tailscale path. Off by default. On, it lets each untagged
 * device of the owner's Tailscale account in with no sign-in: through `tailscale serve` https only (`serve`), or on
 * every tailnet address (`direct`, plain http too).
 *
 * Only a real credential or this computer may widen it (the daemon checks; `mayWiden` says so). A device that got
 * in by the path itself may turn it off or narrow it.
 */
export const TS_LABEL = 'Let my Tailscale devices in without sign-in';
export const TS_HINT_OFF = 'Each device signs in one time with a code, and you can revoke it.';
export const TS_HINT_ON = 'Each device of your Tailscale account with no tag gets full access. It is not in the list, and a revoke does not stop it. Remove a device from your tailnet to stop it.';
export const TS_NO_WIDEN = 'Change this on the Mac, or on a device that signed in with a code.';

const RANK: Record<TailscaleMode, number> = { off: 0, serve: 1, direct: 2 };

export function TailscaleAccessGroup({ httpsOrigin, tcpForward }: {
  /** The first `tailscale serve` https origin that leads to this daemon, or null. */
  httpsOrigin: string | null;
  /** Tailnet ports that `tailscale serve --tcp` forwards raw to the daemon. */
  tcpForward: number[];
}) {
  const [state, setState] = useState<{ mode: TailscaleMode; mayWiden: boolean; running: boolean } | null>(null);
  const [missing, setMissing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let on = true;
    api.getTailscaleAccess()
      .then((s) => { if (on) setState(s); })
      .catch(() => { if (on) setMissing(true); }); // an older daemon, or a hosted box: no group
    return () => { on = false; };
  }, []);

  if (missing || !state) return null;
  const { mode, mayWiden, running } = state;
  const isOn = mode !== 'off';
  const mayPick = (m: TailscaleMode) => mayWiden || RANK[m] <= RANK[mode];

  async function change(next: TailscaleMode) {
    if (!state || next === state.mode || busy) return;
    const before = state;
    setError(null);
    setBusy(true);
    setState({ ...before, mode: next }); // optimistic
    try {
      const r = await api.setTailscaleAccess(next);
      setState((s) => (s ? { ...s, mode: r.mode, mayWiden: r.mayWiden } : s));
    } catch (e) {
      setState(before);
      setError(e instanceof ApiError && e.status === 403 ? TS_NO_WIDEN : 'Could not change this. Try again.');
    } finally { setBusy(false); }
  }

  const toggleBlocked = !running || busy || (!isOn && !mayPick(httpsOrigin ? 'serve' : 'direct'));
  const reason = running && !isOn && !mayWiden ? TS_NO_WIDEN : null;

  return (
    <SettingsGroup title="Tailscale" footer={running && tcpForward.length > 0 ? (
      <span data-testid="tailscale-tcp-warning" style={{ display: 'inline-flex', alignItems: 'flex-start', gap: 6 }}>
        <Warning size={14} weight="bold" aria-hidden style={{ color: 'var(--color-status-yellow)', flexShrink: 0, marginTop: 2 }} />
        <span>{`tailscale serve --tcp sends port ${tcpForward.join(', ')} straight to Dispatch. A device there counts as this computer, whatever this switch says. Remove that forward, or use https.`}</span>
      </span>
    ) : undefined}>
      <SettingsRow
        label={TS_LABEL}
        hint={!running ? 'Tailscale is not running on this computer.' : isOn ? TS_HINT_ON : TS_HINT_OFF}
        control={<Toggle on={isOn} label={TS_LABEL} disabled={toggleBlocked}
          onClick={() => void change(isOn ? 'off' : (httpsOrigin ? 'serve' : 'direct'))} />}
      >
        {(reason || error) && (
          <div role={error ? 'alert' : undefined} data-testid="tailscale-reason"
            style={{ ...noteText, color: error ? 'var(--color-status-red)' : 'var(--color-text-tertiary)' }}>
            {error ?? reason}
          </div>
        )}
      </SettingsRow>
      {running && isOn && (
        <SettingsRow label="Addresses" hint="Which addresses let a device in without sign-in.">
          <Segmented
            ariaLabel="Addresses"
            value={mode}
            onChange={(v) => void change(v as TailscaleMode)}
            options={[
              { value: 'serve', label: 'https only', hint: httpsOrigin ? `Recommended. ${httpsOrigin}` : 'No https address. Run tailscale serve for this port.', disabled: busy || !mayPick('serve') },
              { value: 'direct', label: 'All Tailscale addresses', hint: 'Also plain http. On a network that you do not trust, a page can act as you.', disabled: busy || !mayPick('direct') },
            ]}
          />
        </SettingsRow>
      )}
    </SettingsGroup>
  );
}
