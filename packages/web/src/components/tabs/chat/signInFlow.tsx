import type { Account, ProviderName } from '../../../api/types';
import { api } from '../../../api/client';
import { useAccounts } from '../../../stores/accounts';
import { useUI } from '../../../stores/ui';
import { ClaudeLogin, type SignedInAccount } from '../../endless/ClaudeLogin';
import { CodexLogin } from '../../settings/CodexLogin';
import { startCliSignIn } from '../../../lib/cliSignIn';
import { HARNESSES } from '../../../lib/harnesses';
import { BASE } from '../../../lib/basePath';
import { useSignInRecovered } from '../../../stores/signInRecovered';

/**
 * The sign-in of one signed-out login, shared by the Pretty "signed out" card (SignedOutCard) and Chat's
 * sign-in pill (endless/ChatSignInPill). It picks the EXISTING flow for that login, never a new one:
 *   Claude, an added account → the headless `claude setup-token` flow for it (POST /api/accounts/claude/login)
 *   Claude, the CLI login    → the daemon's own headless login (POST /api/claude-auth/login)
 *   Codex, an added account  → the device code (CodexLogin, POST /api/accounts/codex/:id/login)
 *   Codex CLI login, Grok, OpenCode → the CLI's own sign-in thread ("Sign in — <Harness>", lib/cliSignIn)
 *   Grok, an added account → that account's sign-in thread ("Sign in — Grok (<name>)", its GROK_AUTH_PATH)
 */
export type SignInFlow = 'claude-cli' | 'claude-account' | 'codex-account' | 'cli-thread';

/** The flow for a login of a harness (`claude-code`, `codex`, …); `account` is the signed-out account, if known. */
export function signInFlowOf(type: string, account: Account | undefined): SignInFlow {
  const isCliLogin = !account || account.isCli;
  // A hosted box (served under a base path) has no terminal: its Codex CLI login uses the device code
  // here too (core routes/accounts.ts accepts `cli` there), never a "Sign in — Codex" terminal thread.
  const hosted = BASE !== '';
  return type === 'claude-code' ? (isCliLogin ? 'claude-cli' : 'claude-account')
    : type === 'codex' && (!isCliLogin || hosted) ? 'codex-account'
      : 'cli-thread';
}

/** The sign-in itself, for every flow but the CLI thread (signInFlowOf). It starts at once. */
export function SignInFlowBody({ flow, account, onDone, onCancel }: {
  flow: Exclude<SignInFlow, 'cli-thread'>;
  account: Account | undefined;
  /** `account`: where a Claude sign-in landed, when the daemon says it. It can be another account than `account` above. */
  onDone: (account?: SignedInAccount) => void;
  onCancel: () => void;
}) {
  if (flow === 'codex-account') return <CodexLogin accountId={account && !account.isCli ? account.id : 'cli'} onDone={() => onDone()} onCancel={onCancel} />;
  if (flow === 'claude-account') return <ClaudeLogin autoStart start={() => api.accountsClaudeLogin(account!.label, account!.id)} onDone={onDone} buttonLabel="Sign in" />;
  return <ClaudeLogin autoStart onDone={onDone} buttonLabel="Sign in" />;
}

/** A sign-in finished: the accounts load again (not `load`, which keeps a list it has), and every signed-out card of that account hears it. */
export function noteSignedIn(provider: string, accountId: string | undefined): void {
  void useAccounts.getState().reload();
  useSignInRecovered.getState().mark(provider, accountId);
}

/** The CLI's own sign-in thread in a project, opened. Resolves when the thread exists. With `account`, the thread signs in that added account. */
export async function openCliSignInThread(sessionId: string, type: string, account?: { id: string; label: string }): Promise<void> {
  const harness = HARNESSES.find((h) => h.type === type);
  const id = await startCliSignIn(sessionId, (harness?.provider ?? 'claude') as ProviderName, harness?.label ?? type, account);
  useUI.getState().requestOpenTab(id);
}
