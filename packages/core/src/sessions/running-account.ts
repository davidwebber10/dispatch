// packages/core/src/sessions/running-account.ts
// The account a CLI (PTY) thread's process runs on (plan 2026-12-21, 2.6). A structured thread does not need it:
// its manager keeps the account on its session, and its events carry it.
//
// Set by the PTY spawn from the same answer its env was built from (spawnLogin, `pretty = false`), so a CLI-view
// thread of a harness whose Pretty threads share one process is filed under its own account, not the CLI login.
// Cleared by the PTY exit only when the exit's pid is the stored one: an account switch kills, then spawns, and a
// late exit of the old process must not wipe the new entry. In memory: a PTY process does not outlive the daemon.

export interface RunningAccount { accountId: string | null; pid: number }

export class RunningAccounts {
  private readonly map = new Map<string, RunningAccount>();

  /** A PTY process started on `accountId` (null: no account, as a company-model thread). */
  set(terminalId: string, accountId: string | null, pid: number): void {
    this.map.set(terminalId, { accountId, pid });
  }

  /** The PTY process `pid` ended. A different stored pid is a newer process: it stays. */
  exited(terminalId: string, pid: number | undefined): void {
    const cur = this.map.get(terminalId);
    if (cur && (pid === undefined || cur.pid === pid)) this.map.delete(terminalId);
  }

  /** The entry, or undefined when no PTY process of the thread runs (none started in this daemon). */
  get(terminalId: string): RunningAccount | undefined {
    return this.map.get(terminalId);
  }
}
