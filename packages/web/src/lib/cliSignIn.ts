import { api } from '../api/client';
import { useTabs } from '../stores/tabs';
import type { ProviderName } from '../api/types';

/**
 * The CLI's own sign-in (its plain login command, e.g. `codex login`): a shell thread
 * "Sign in — <Harness>" in the project, which the daemon starts with that command
 * (config.signIn). Shared by the New Thread modal's sign-in gate and the Pretty "signed out"
 * card, so there is one implementation. Resolves with the new thread's id for the caller to open.
 */
export async function startCliSignIn(sessionId: string, provider: ProviderName, harnessLabel: string, account?: { id: string; label: string }): Promise<string> {
  // With an added account (a Grok account, plan 2026-12-08 Task 10), the daemon starts the login
  // with that account's environment (`config.accountId`), so the login lands in its folder.
  const t = await api.createTerminal(sessionId, {
    type: 'shell',
    label: account ? `Sign in — ${harnessLabel} (${account.label})` : `Sign in — ${harnessLabel}`,
    config: account ? { signIn: provider, accountId: account.id } : { signIn: provider },
  });
  await useTabs.getState().loadTabs(sessionId);
  useTabs.getState().markLoading(t.id);
  return t.id;
}
