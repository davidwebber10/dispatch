import { SHARE_TOOL_GROUPS, type ShareToolGroupKey } from '../../lib/shareTools';
import { fontVar } from '../../lib/fontSize';

/**
 * The tool-group checkboxes of a share (spec 2026-12-01, "Tool groups"): what a viewer's prompt may
 * use in Interact mode. The Share dialog and Settings > Sharing (the defaults) both draw it.
 */
export function ShareToolChecks({ value, onChange, disabled }: {
  value: ShareToolGroupKey[];
  onChange: (groups: ShareToolGroupKey[]) => void;
  disabled?: boolean;
}) {
  const on = new Set(value);
  const toggle = (k: ShareToolGroupKey) => {
    const next = new Set(on);
    if (next.has(k)) next.delete(k); else next.add(k);
    onChange(SHARE_TOOL_GROUPS.filter((g) => next.has(g.key)).map((g) => g.key));
  };
  return (
    <div role="group" aria-label="Tools a viewer may use" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      {SHARE_TOOL_GROUPS.map((g) => (
        <label key={g.key} style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: fontVar(13), color: 'var(--color-text-primary)', cursor: disabled ? 'default' : 'pointer', opacity: disabled ? 0.5 : 1 }}>
          <input type="checkbox" checked={on.has(g.key)} disabled={disabled} onChange={() => toggle(g.key)} style={{ margin: 0, accentColor: 'var(--color-accent)' }} />
          <span>{g.label}</span>
          <span style={{ font: `400 ${fontVar(11)} var(--font-mono)`, color: 'var(--color-text-tertiary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 }}>
            {g.tools.join(', ')}
          </span>
        </label>
      ))}
      <span style={{ fontSize: fontVar(11.5), color: 'var(--color-text-tertiary)', lineHeight: 1.4 }}>Every other tool is blocked in a viewer's turn.</span>
    </div>
  );
}
