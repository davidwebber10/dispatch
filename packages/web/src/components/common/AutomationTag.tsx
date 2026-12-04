import type { Terminal } from '../../api/types';
import { fontVar } from '../../lib/fontSize';

/** True for a thread that a host's automation run started (the daemon's `origin`, core sessions/thread-origin.ts). */
export function isAutomationThread(t: Pick<Terminal, 'origin'> | null | undefined): boolean {
  return t?.origin?.kind === 'automation';
}

/** The small "Automation" label on such a thread's row in the sidebar. */
export function AutomationTag({ size = 10 }: { size?: number }) {
  return (
    <span data-automation-tag title="Started by an automation run. Nobody watches it while it runs."
      style={{
        flexShrink: 0, padding: '0 5px', borderRadius: 'var(--radius-xs)',
        border: '1px solid var(--color-border)', color: 'var(--color-text-tertiary)',
        font: `500 ${fontVar(size)} var(--font-mono)`, lineHeight: 1.5, whiteSpace: 'nowrap',
      }}>
      Automation
    </span>
  );
}
