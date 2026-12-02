import { ArrowsLeftRight } from '@phosphor-icons/react';
import { friendlyModelName } from '../../../lib/modelName';
import { fontVar } from '../../../lib/fontSize';

// Its own module, with no store (2026-12-01): the share viewer page draws the same timeline as the
// owner (renderTimeline), and ModelSwitcher.tsx pulls in the model controls and the daemon client.

/** The chat line a switch leaves (a `system` item with systemKind 'model'). */
export function ModelNotice({ model }: { model: string }) {
  const name = friendlyModelName(model) ?? model;
  return (
    <div role="status" style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '4px 0', color: 'var(--color-text-tertiary)' }}>
      <span aria-hidden="true" style={{ flex: 1, height: 1, background: 'var(--color-border)' }} />
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: fontVar(11.5) }} title={model}>
        <ArrowsLeftRight size={12} weight="bold" />
        {`Model switched to ${name}`}
      </span>
      <span aria-hidden="true" style={{ flex: 1, height: 1, background: 'var(--color-border)' }} />
    </div>
  );
}
