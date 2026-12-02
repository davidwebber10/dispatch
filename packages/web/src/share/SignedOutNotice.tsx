import { WarningCircle } from '@phosphor-icons/react';
import { fontVar } from '../lib/fontSize';

/**
 * The viewer's read-only line in place of a failed turn whose agent login is signed out (the owner sees their
 * SignedOutCard there, with Sign in; signing in is the owner's action). Tokens only, so it reads in both themes.
 */
export function SignedOutNotice({ ownerName }: { ownerName: string }) {
  return (
    <div data-testid="viewer-signed-out" role="status"
      style={{ display: 'flex', alignItems: 'center', gap: 9, padding: '10px 12px', border: '1px solid var(--color-border)', borderRadius: 'var(--radius-md)', background: 'var(--color-elevated)', font: `400 ${fontVar(13)} var(--font-sans)`, color: 'var(--color-text-secondary)' }}>
      <WarningCircle size={16} weight="fill" color="var(--color-status-amber)" style={{ flexShrink: 0 }} />
      <span>The agent is signed out. {ownerName} must sign in again before the thread goes on.</span>
    </div>
  );
}
