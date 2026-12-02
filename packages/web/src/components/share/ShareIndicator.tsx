import { Eye } from '@phosphor-icons/react';
import { fontVar } from '../../lib/fontSize';

/**
 * The share mark on every place a shared thread is listed: the thread tab at the top, the thread
 * row in the sidebar and the phone's thread list (owner, 2026-12-01). The owner picked this look
 * (options A + E) from five; the whole look is in this one file.
 *
 * An eye and the viewer count. Grey "0" while nobody is in. Green with the
 * count while people are in, and the eye breathes slowly (2.4 s) only then, with no motion under
 * prefers-reduced-motion. Amber while a viewer's prompt waits for the owner's approval.
 */
export function ShareIndicator({ viewers, live, waiting = false, size = 12 }: {
  /** How many viewers are in now. */
  viewers: number;
  /** The Mac is connected to the share room. Offline: the mark is dimmed. */
  live: boolean;
  /** A viewer's prompt waits for approval. */
  waiting?: boolean;
  size?: number;
}) {
  ensureStyle();
  const busy = viewers > 0;
  const color = waiting ? 'var(--color-status-amber)' : busy ? 'var(--color-status-green)' : 'var(--color-text-tertiary)';
  const label = `Shared live: ${viewers} ${viewers === 1 ? 'viewer' : 'viewers'}${waiting ? ', a prompt waits for you' : ''}${live ? '' : ', offline'}`;
  return (
    <span data-testid="share-indicator" data-state={waiting ? 'waiting' : busy ? 'in' : 'empty'} role="img" aria-label={label} title={label}
      style={{ display: 'inline-flex', alignItems: 'center', gap: 3, flexShrink: 0, color, opacity: live ? 1 : 0.5, font: `600 ${fontVar(size - 1)} var(--font-mono)`, lineHeight: 1 }}>
      <Eye size={size + 1} weight={busy || waiting ? 'fill' : 'regular'} className={busy ? 'share-indicator-breathe' : undefined} />
      <span>{viewers}</span>
    </span>
  );
}

const CSS = `@keyframes shareIndicatorBreathe { 0%,100% { opacity: .55; transform: scale(.92) } 50% { opacity: 1; transform: scale(1.06) } }
.share-indicator-breathe { animation: shareIndicatorBreathe 2.4s ease-in-out infinite; transform-origin: center; }
@media (prefers-reduced-motion: reduce) { .share-indicator-breathe { animation: none; } }`;
let styled = false;
function ensureStyle(): void {
  if (styled || typeof document === 'undefined') return;
  styled = true;
  const el = document.createElement('style');
  el.dataset.share = 'indicator';
  el.textContent = CSS;
  document.head.appendChild(el);
}
