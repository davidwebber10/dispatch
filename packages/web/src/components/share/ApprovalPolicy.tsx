import { Warning } from '@phosphor-icons/react';
import type { ShareApproval } from '../../api/share';
import { fontVar } from '../../lib/fontSize';

/** The policy when a share or a default has none (an older daemon): the AI filter. */
export const DEFAULT_APPROVAL: ShareApproval = 'filter';
export const ALLOW_WARNING = 'Messages go straight to the agent with no check. Use only with people you trust.';

export const APPROVAL_OPTIONS: { value: ShareApproval; label: string; hint: string; recommended?: boolean }[] = [
  { value: 'ask', label: 'Ask me every time', hint: 'Every message waits for you. An approved message runs with all the tools of this thread, not only the tools below.' },
  { value: 'filter', label: 'AI filter', hint: 'An AI check lets safe messages through. Anything suspicious waits for your approval.', recommended: true },
  { value: 'allow', label: 'Always allow', hint: 'No check and no approval.' },
];

/**
 * "Viewer messages" (owner, 2026-12-01): what happens to a viewer's message in Interact mode. With
 * `lockedReason`, only "Ask me every time" can be picked. Always
 * allow is dangerous: it shows a red warning, and with `confirm` the caller also asks for an
 * "I understand" tick before it may use it (the Share dialog does; the Settings default does not).
 */
export function ApprovalPolicy({ value, onChange, confirm, confirmed = false, onConfirmed, lockedReason }: {
  value: ShareApproval;
  /** Only "Ask me every time" may be picked (a full-control tool is on); the reason shows under the choices. */
  lockedReason?: string | null;
  onChange: (v: ShareApproval) => void;
  /** Show the "I understand" tick under the warning. */
  confirm?: boolean;
  confirmed?: boolean;
  onConfirmed?: (on: boolean) => void;
}) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <div role="radiogroup" aria-label="Viewer messages" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        {APPROVAL_OPTIONS.map((o) => {
          const on = value === o.value;
          const danger = o.value === 'allow';
          const off = !!lockedReason && o.value !== 'ask';
          return (
            <label key={o.value} style={{
              display: 'flex', alignItems: 'flex-start', gap: 9, padding: '8px 10px', cursor: off ? 'not-allowed' : 'pointer', opacity: off ? 0.55 : 1, borderRadius: 'var(--radius-md)',
              border: `1px solid ${on ? (danger ? 'var(--color-status-red)' : 'var(--color-accent)') : 'var(--color-border)'}`,
              background: on ? `color-mix(in srgb, ${danger ? 'var(--color-status-red)' : 'var(--color-accent)'} 8%, transparent)` : 'transparent',
            }}>
              <input type="radio" name="share-approval" value={o.value} checked={on} disabled={off} onChange={() => onChange(o.value)} style={{ margin: '2px 0 0', accentColor: danger ? 'var(--color-status-red)' : 'var(--color-accent)' }} />
              <span style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: fontVar(13), fontWeight: 500, color: danger ? 'var(--color-status-red)' : 'var(--color-text-primary)' }}>
                  {o.label}
                  {o.recommended && <span style={{ font: `500 ${fontVar(9.5)} var(--font-mono)`, letterSpacing: '0.6px', textTransform: 'uppercase', color: 'var(--color-accent)', border: '1px solid color-mix(in srgb, var(--color-accent) 50%, transparent)', borderRadius: 'var(--radius-xs)', padding: '1px 5px' }}>Recommended</span>}
                </span>
                <span style={{ fontSize: fontVar(12), lineHeight: 1.4, color: 'var(--color-text-tertiary)' }}>{o.hint}</span>
              </span>
            </label>
          );
        })}
      </div>
      {lockedReason && (
        <span data-testid="share-approval-locked" style={{ fontSize: fontVar(12), lineHeight: 1.4, color: 'var(--color-text-secondary)' }}>{lockedReason}</span>
      )}
      {value === 'allow' && <AllowWarning confirm={confirm} confirmed={confirmed} onConfirmed={onConfirmed} />}
    </div>
  );
}

/**
 * The red Always allow warning, with the "I understand" tick when `confirm` is set. `children` go
 * under the tick (the Share dialog's Save changes and Cancel on a live link).
 */
export function AllowWarning({ confirm, confirmed = false, onConfirmed, children }: {
  confirm?: boolean; confirmed?: boolean; onConfirmed?: (on: boolean) => void; children?: React.ReactNode;
}) {
  return (
    <div role="alert" data-testid="share-allow-warning" style={{ display: 'flex', flexDirection: 'column', gap: 8, padding: '9px 11px', borderRadius: 'var(--radius-md)', border: '1px solid color-mix(in srgb, var(--color-status-red) 55%, transparent)', background: 'color-mix(in srgb, var(--color-status-red) 10%, transparent)' }}>
      <span style={{ display: 'flex', alignItems: 'flex-start', gap: 8, fontSize: fontVar(12.5), lineHeight: 1.45, color: 'var(--color-status-red)', fontWeight: 500 }}>
        <Warning size={15} weight="bold" style={{ flexShrink: 0, marginTop: 1 }} />
        {ALLOW_WARNING}
      </span>
      {confirm && (
        <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: fontVar(12.5), color: 'var(--color-text-primary)', cursor: 'pointer' }}>
          <input type="checkbox" checked={confirmed} onChange={(e) => onConfirmed?.(e.target.checked)} style={{ margin: 0, accentColor: 'var(--color-status-red)' }} />
          I understand
        </label>
      )}
      {children}
    </div>
  );
}
