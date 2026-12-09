import { create } from 'zustand';
import { accountProviderOfType } from '../lib/accountProviders';

/**
 * A sign-in finished for an account (the Sign in on a "signed out" card, or "Sign in again" in Settings).
 * A signed-out card of that account, in any thread, then says "Signed in" with a Retry button instead of
 * asking for a sign-in again, when the sign-in is newer than the failure the card shows (the daemon puts
 * the failure time on the frame). Not saved: a reload shows the real state from the daemon.
 */
/**
 * The key of one account. `provider` is either name of it (review A8): a thread frame names the thread
 * type (`antigravity`, `claude-code`), Settings names the account provider (`agy`, `claude`). The
 * provider table converts a type to its provider, so both reach the same key.
 */
export const signInKey = (provider: string, accountId?: string): string => `${accountProviderOfType(provider) ?? provider}:${accountId || 'cli'}`;

interface State {
  /** When each account's last sign-in finished (epoch ms). */
  at: Record<string, number>;
  mark: (provider: string, accountId?: string) => void;
}

export const useSignInRecovered = create<State>((set) => ({
  at: {},
  mark: (provider, accountId) => set((s) => ({ at: { ...s.at, [signInKey(provider, accountId)]: Date.now() } })),
}));
