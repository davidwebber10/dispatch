import type { ConvItem } from '../../../api/types';
import { isClaudeAuthError, isClaudeLoginFailure } from '../../../lib/claudeAuthError';

// The items a signed-out agent login touches (moved from ChatView.tsx, one renderer 2026-12-02): the owner's
// ChatView and the share viewer page both draw a sign-in notice in place of the failed result and drop the
// CLI's login-error prose. No store and no daemon client, so the viewer bundle may hold it.

/** The thread's last result, when it is a Claude login failure in a Claude thread: it gets the login box. */
/**
 * The failed turn a sign-in fixes: the LAST result, when it is an error and the daemon said the
 * login is signed out (`authRequired`, any harness), or — for a Claude thread whose history has
 * no such event (older turns, REST pages) — its text is a login failure by the daemon's own rule.
 */
export function loginItemFor(type: string | undefined, items: ConvItem[], authRequired = false): ConvItem | null {
  if (type !== 'claude-code' && !authRequired) return null;
  for (let k = items.length - 1; k >= 0; k--) {
    const it = items[k];
    if (it.kind !== 'result') continue;
    return it.isError && (authRequired || isClaudeLoginFailure(it.text ?? '')) ? it : null;
  }
  return null;
}

/**
 * The CLI's own login-error prose in the failed turn (Claude Code writes "Not logged in · Please
 * run /login" as a synthetic assistant message before the error result). With the signed-out card
 * shown, it is the same raw error twice, so it is left out. Only since the last turn that worked;
 * never the prose of a turn that succeeded.
 */
export function authProseToHide(items: ConvItem[], loginItem: ConvItem | null): Set<ConvItem> {
  const out = new Set<ConvItem>();
  if (!loginItem) return out;
  // From the end, not from the result: a REST page and the ws replay can order the turn's
  // synthetic prose after its result.
  for (let k = items.length - 1; k >= 0; k--) {
    const it = items[k];
    // The run of failures since the last turn that WORKED (a REST page and the ws replay can put
    // a second copy of the user's message between the prose and the result).
    if (it.kind === 'result' && !it.isError) break;
    if (it.kind === 'assistant' && isClaudeAuthError(it.text ?? '') && (it.text ?? '').length < 300) out.add(it);
  }
  return out;
}
