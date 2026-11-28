/**
 * Chat's sign-in pill (owner, 2026-11-28: "when Chat gets logged out why can't it just show me a login
 * pill and I click to log back in?"). Which accounts are signed out FOR CHAT: Chat's own turn failed on
 * its login, or a thread that Chat started (config.origin 'endless') stopped on it.
 *
 * Written when the failure happens and cleared when the account signs in or a turn works again. No timer
 * and no scan (owner rule). In memory only: after a daemon restart the next failure records it again.
 * Every change reaches the page as one `endless:signed-out` broadcast with the whole list.
 */
import type Database from 'better-sqlite3';
import * as terminalsDb from '../db/terminals.js';
import { threadOrigin } from './reports.js';

export type SignedOutProvider = 'claude' | 'codex';

/** A thread that Chat started and that stopped on its login: what "Restart N stopped threads" restarts. */
export interface SignedOutThread { id: string; label: string; sessionId: string }

export interface SignedOutEntry {
  provider: SignedOutProvider;
  accountId: string;
  /** False after a sign-in of the account: the entry then only offers to restart its stopped threads. */
  signedOut: boolean;
  /** When the latest failure happened (epoch ms). */
  at: number;
  /** The short reason (auth/auth-failure.ts), e.g. "The login expired". */
  reason: string;
  /** Chat's own turn failed on this account. */
  chat: boolean;
  threads: SignedOutThread[];
}

export const isSignedOutProvider = (v: unknown): v is SignedOutProvider => v === 'claude' || v === 'codex';

export class SignedOutRecord {
  private readonly entries = new Map<string, SignedOutEntry>();

  constructor(private readonly onChange: (entries: SignedOutEntry[]) => void, private readonly now: () => number = Date.now) {}

  /** Newest failure first. Copies: a caller cannot change the record. */
  list(): SignedOutEntry[] {
    return [...this.entries.values()].sort((a, b) => b.at - a.at).map((e) => ({ ...e, threads: e.threads.map((t) => ({ ...t })) }));
  }

  chatFailed(provider: SignedOutProvider, accountId: string, reason: string): void {
    const e = this.failed(provider, accountId, reason);
    e.chat = true;
    this.changed();
  }

  threadFailed(thread: SignedOutThread, provider: SignedOutProvider, accountId: string, reason: string): void {
    // A thread is in one entry only: the account it failed on last.
    const e = this.failed(provider, accountId, reason);
    for (const other of this.entries.values()) if (other !== e) other.threads = other.threads.filter((t) => t.id !== thread.id);
    if (!e.threads.some((t) => t.id === thread.id)) e.threads.push({ ...thread });
    this.prune();
    this.changed();
  }

  /** Chat's turn on this account worked: the login works. */
  chatSucceeded(provider: SignedOutProvider, accountId: string): void {
    const e = this.entries.get(key(provider, accountId));
    if (!e) return;
    e.signedOut = false;
    e.chat = false;
    this.prune();
    this.changed();
  }

  /** The account signed in. Its stopped threads stay, for "Restart N stopped threads". */
  signedIn(provider: SignedOutProvider, accountId: string): void {
    const e = this.entries.get(key(provider, accountId));
    if (!e || (!e.signedOut && !e.chat)) return;
    e.signedOut = false;
    e.chat = false;
    this.prune();
    this.changed();
  }

  /** A thread ran a good turn (or was restarted): it is not stopped any more. */
  threadSucceeded(threadId: string): void {
    let hit = false;
    for (const e of this.entries.values()) {
      const kept = e.threads.filter((t) => t.id !== threadId);
      if (kept.length !== e.threads.length) { e.threads = kept; hit = true; }
    }
    if (!hit) return;
    this.prune();
    this.changed();
  }

  /** Dismiss (X): the entry goes until the next failure. */
  dismiss(provider: SignedOutProvider, accountId: string): void {
    if (this.entries.delete(key(provider, accountId))) this.changed();
  }

  private failed(provider: SignedOutProvider, accountId: string, reason: string): SignedOutEntry {
    const k = key(provider, accountId);
    let e = this.entries.get(k);
    if (!e) { e = { provider, accountId, signedOut: true, at: 0, reason, chat: false, threads: [] }; this.entries.set(k, e); }
    e.signedOut = true;
    e.at = this.now();
    e.reason = reason;
    return e;
  }

  /** An entry stays while it says something about Chat: its own turn failed, or a thread waits for a restart. */
  private prune(): void {
    for (const [k, e] of this.entries) if (!e.chat && e.threads.length === 0) this.entries.delete(k);
  }

  private changed(): void {
    try { this.onChange(this.list()); } catch (err) { console.warn('[endless] the signed-out broadcast failed:', err); }
  }
}

const key = (provider: string, accountId: string) => `${provider}:${accountId}`;

interface ManagerLike {
  on(event: string, fn: (...args: any[]) => void): unknown;
  off(event: string, fn: (...args: any[]) => void): unknown;
}

/**
 * The threads that Chat started: an `auth-required` of such a thread puts it in the record, under the
 * account its frame names (the thread's config.accountId, else the default, stamped by the manager). The
 * end of the failed turn itself (`failed` for Claude, `idle` for Codex and ACP) comes right after it and
 * is not a good turn; the next end that is not `failed` is, and takes the thread out of the record.
 */
export function wireChatThreadSignedOut(deps: { db: Database.Database; managers: Iterable<ManagerLike>; record: SignedOutRecord }): () => void {
  const failedTurnEnd = new Set<string>();
  const offs: Array<() => void> = [];
  const chatThread = (id: string): SignedOutThread | null => {
    const t = terminalsDb.getById(deps.db, id);
    if (!t || t.archived_at || threadOrigin(t) !== 'endless') return null;
    return { id: t.id, label: t.label, sessionId: t.session_id };
  };
  for (const m of deps.managers) {
    const onAuth = (id: string, frame: any) => {
      try {
        const provider = frame?.provider;
        const accountId = typeof frame?.accountId === 'string' && frame.accountId ? frame.accountId : null;
        if (!isSignedOutProvider(provider) || !accountId) return; // Grok and OpenCode have no accounts to sign in
        const thread = chatThread(id);
        if (!thread) return;
        failedTurnEnd.add(id);
        deps.record.threadFailed(thread, provider, accountId, typeof frame.reason === 'string' ? frame.reason : 'Not signed in');
      } catch (err) { console.warn('[endless] could not record a signed-out thread:', err); }
    };
    const onFailed = (id: string) => { failedTurnEnd.delete(id); };
    const onGood = (id: string) => {
      if (failedTurnEnd.delete(id)) return;
      deps.record.threadSucceeded(id);
    };
    const good = ['idle', 'scheduled', 'needs-help'];
    m.on('auth-required', onAuth);
    m.on('failed', onFailed);
    for (const e of good) m.on(e, onGood);
    offs.push(() => { m.off('auth-required', onAuth); m.off('failed', onFailed); for (const e of good) m.off(e, onGood); });
  }
  return () => { for (const o of offs) o(); failedTurnEnd.clear(); };
}
