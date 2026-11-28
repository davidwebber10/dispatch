import { useState } from 'react';
import { ConfirmModal } from '../common/ConfirmModal';
import { useChatSettings } from '../endless/useChatSettings';
import { harnessOf } from '../endless/chatHarness';
import { FAST_CLAUDE_WARNING, FAST_CODEX_WARNING, FAST_OLD_DAEMON, FAST_SCOPE, fastKnown, fastOn } from '../endless/fastMode';
import { SettingsGroup, SettingsRow, Toggle, noteText } from './ui';
import { fontVar } from '../../lib/fontSize';

/**
 * Settings > Chat (2026-11-28): fast mode, Off by default. A daemon setting for all of Chat (every device takes it
 * through the `endless:settings` broadcast). Turning it on asks first, because a Claude fast reply costs real money.
 * On a Claude model with no fast mode the switch is disabled and says why; the daemon then sends no flag.
 */
export function ChatSection() {
  const { settings, apply } = useChatSettings();
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const known = fastKnown(settings);
  const on = fastOn(settings);
  const available = settings?.fastAvailable === true;
  const codex = harnessOf(settings) === 'codex';

  const save = (fast: boolean) => {
    setError(null);
    apply({ fast }).catch((e: unknown) => setError(e instanceof Error ? e.message : 'The daemon did not save the change.'));
  };
  const flip = () => { if (on) save(false); else setConfirm(true); };

  const hint = !settings ? 'Loading.' : !known ? FAST_OLD_DAEMON : !available ? settings.fastReason ?? 'This model has no fast mode.' : 'Faster Chat replies that use more.';
  const warnings = codex ? [FAST_CODEX_WARNING, FAST_CLAUDE_WARNING] : [FAST_CLAUDE_WARNING, FAST_CODEX_WARNING];
  return (
    <>
      <SettingsGroup title="Speed" footer={FAST_SCOPE}>
        <SettingsRow label="Fast mode" hint={hint}
          control={<Toggle on={on} disabled={!known || !available} onClick={flip} label="Fast mode" />}>
          <div data-testid="fast-warning" role="note" style={{ display: 'flex', flexDirection: 'column', gap: 4, padding: '8px 10px', borderRadius: 'var(--radius-md)', border: '1px solid var(--color-status-yellow)', background: 'var(--color-elevated)' }}>
            {warnings.map((w) => <span key={w} style={{ fontSize: fontVar(12), lineHeight: 1.45, color: 'var(--color-text-secondary)' }}>{w}</span>)}
          </div>
          {error && <div role="alert" style={{ ...noteText, color: 'var(--color-status-red)' }}>{error}</div>}
        </SettingsRow>
      </SettingsGroup>
      <ConfirmModal open={confirm} title="Turn on fast mode?" confirmLabel="Turn on"
        message={codex ? FAST_CODEX_WARNING : FAST_CLAUDE_WARNING}
        onCancel={() => setConfirm(false)}
        onConfirm={() => { setConfirm(false); save(true); }}>
        <span style={{ display: 'block', marginTop: 8 }}>{codex ? FAST_CLAUDE_WARNING : FAST_CODEX_WARNING}</span>
        <span style={{ display: 'block', marginTop: 8 }}>{FAST_SCOPE}</span>
      </ConfirmModal>
    </>
  );
}
