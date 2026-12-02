// Which threads' processes have the share tool gate (security review 2, L9).
//
// A Claude process gets the PreToolUse command hook through its settings, but the owner can turn every hook
// off (`disableAllHooks`). Then a CLI viewer turn would have no gate. So a CLI process counts as gated only
// after one of its hooks has called the daemon (SessionStart, UserPromptSubmit, …): hooks run, so the gate
// hook runs too. A Pretty process is marked at its start: its `can_use_tool` path checks the gate as well.

export class GateReadiness {
  private readonly ready = new Set<string>();
  private readonly expecting = new Set<string>();

  /** A Pretty process started with the gate hook: ready now. */
  mark(terminalId: string): void {
    this.expecting.delete(terminalId);
    this.ready.add(terminalId);
  }

  /** A CLI process started with the gate hook: ready at its first hook call. */
  expect(terminalId: string): void {
    this.ready.delete(terminalId);
    this.expecting.add(terminalId);
  }

  /** A Claude hook of the thread called the daemon. */
  seen(terminalId: string): void {
    if (!this.expecting.delete(terminalId)) return;
    this.ready.add(terminalId);
  }

  has(terminalId: string): boolean { return this.ready.has(terminalId); }
}
