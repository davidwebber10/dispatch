# Usage gauge with two Claude accounts: fix plan

Date: 2026-12-21. Base: origin/main 06046b43 (live daemon 4.27.2).
Status: plan only. No code changed. No change to the live daemon.
Revision 2: applies the design review (agent 37e2a504, "approve with changes") and the owner decisions
N44 and N45. Decision ids: N42 was UM-1, N43 was UM-2, N44 was UM-3, N45 was UM-4.
Revision 3 (PR 2 only): the owner decided N42 B, N43 A and N47 A. This revision folds in the design
review's re-check items for PR 2 and designs N47 (section 2.9, 3.6). PR 1 (sections 2.2 to 2.5, 4.1, 5.1
and "PR 1" in section 6) is unchanged; it is being built on `fix/usage-attribution`.

## The report

The owner has two Claude accounts in Dispatch. One is the CLI login on this machine, a Team seat in the
company organization. The other is an added account, "Personal Ultra", a login folder at
`~/.dispatch/claude-accounts/5c1f2b6d`. The owner says Ultra has no 5-hour limit. The usage display still
shows a 5-hour window for it, at 100%, and the chip reads as maxed out.

The owner is right. The display is wrong for the personal account.

## 1. Root cause

### 1.1 What each account really reports

Claude Code's own `get_usage` control request was run once for each login (read only, no model turn, the
same request `limits/claude-get-usage.ts` sends):

| Account | `subscription_type` | `five_hour` | `seven_day` | `limits[]` |
|---|---|---|---|---|
| CLI login (Team) | `team` | 100%, resets 2026-12-21 20:10 UTC | 11% | `session` 100% critical, `weekly_all` 11%, Fable 8% |
| Personal Ultra | `max` | **`null`** | 2%, resets 2026-12-26 07:00 UTC | `weekly_all` 2%, Fable 0%. **No `session` entry.** |

The shape of the answer matters (review change 1). The `response` object has the top-level keys
`behaviors`, `rate_limits`, `rate_limits_available`, `session` and `subscription_type`. The windows,
`limits[]` and `extra_usage` are all **inside `rate_limits`**. It is not the `/api/oauth/usage` body.

The personal folder's `.claude.json` names the plan: `oauthAccount.planDisplayName` is `"Ultra"`,
`organizationType` is `claude_max`, `organizationRateLimitTier` is `default_claude_max_20x`.

This matches Anthropic's plan change. On 2026-10-30 Anthropic renamed Max 20x to Ultra and removed the
5-hour window for verified Ultra accounts. The weekly limit stays. Sources: Online Tech Tips, "Anthropic
removes Claude Code's five-hour usage cap for Ultra subscribers"
(https://www.online-tech-tips.com/anthropic-claude-code-five-hour-limit-removed-ultra/), and The New Stack
(https://thenewstack.io/claude-ultra-session-limit/). These are secondary sources. The CLI's own answer
above is the primary evidence. An Ultra account that is not yet verified can still have a 5-hour window,
so Dispatch must show whatever the account reports. It must not hard-code "Ultra has no 5-hour window".

So the personal account has no 5-hour window. Every 5-hour figure filed under it came from the Team login.

### 1.2 How a Team figure landed on the personal account

The full sequence, from the DB, the lifecycle events, the transcripts and `/proc/<pid>/environ`:

1. Several older coordinator threads have no saved account (`config.accountId` absent): `058d472d`
   (order-cancellation), `be8a1b73`, `143df354`, `d8292299`, `c158b499`. #236 (4.27.1) saves the account only
   for new threads. For an older thread with a conversation it saves nothing and runs on "today's
   default" (`sessions/thread-spawner.ts:330-352`, comment: "Known limit: a later change of the default
   moves such a thread").
2. Those processes were spawned while the Claude default was the CLI login. Their env has no
   `CLAUDE_CONFIG_DIR`, so they run on the Team login.
3. At 17:36:49 UTC two threads hit the Team 5-hour limit: `7c75df60` (saved account `cli`) and `c772079f`
   (then on the Team login). Both were parked with "You've hit your 5-hour limit · resets 8:10pm (UTC)".
4. At 18:41:46 UTC `accounts.json` was written. The Claude default is now `5c1f2b6d` (Personal Ultra).
5. At 18:42:53 UTC `c772079f` was switched to Personal Ultra. Its config now says `5c1f2b6d` and its new
   process runs with the personal `CLAUDE_CONFIG_DIR`. Its park row was not touched. It still counts as
   paused on the session limit until 20:10.
6. At 18:43:28.9 UTC thread `058d472d` (no saved account, process still on the Team login) ran a turn. The
   turn hit the Team 5-hour limit. Its `rate_limit_event` reached `daemon/wire-limits.ts:106-112`, which
   picks the account like this:

   ```ts
   const own = m === endlessManager ? endless.accountOfProcess(id) : threadAccountId(terminalsDb.getById(db, id)?.config);
   const acc = own ?? accounts.defaultId('claude');
   ```

   No saved account, so `acc` = the **current** default = `5c1f2b6d`. The Team figures were recorded under
   `claude-code@5c1f2b6d`. Its `figureAt.five_hour` is 1797878608908 = 18:43:28.9, the same instant.
   The event carries `unifiedWindows`, so **every** Team window went in, the weekly one too, not only
   `five_hour`. The Team weekly samples are in the personal forecast history as well.
7. Every later read of the personal account (`get_usage`, about every 2 minutes) reported `seven_day`
   only. That read merges (`replace = false`, `limits/claude-get-usage.ts:92`), and
   `windowsFromGetUsage` (`claude-get-usage.ts:32-43`) silently skips a `null` window. So the wrong
   `five_hour` is never removed. It stays until one hour past its reset (`limits/snapshot.ts:152`), that
   is 21:10 UTC.
8. The gauge raised a push for it. `usage_limit_alerts` holds `claude-code|acct:5c1f2b6d|five_hour|1797883800000`
   next to the Team key. The owner may have had a "Claude (Personal Ultra) usage at 100%" push.

The two entries have the same `resetsAt` to the millisecond because they are the same Team window.

### 1.3 The defects, by file

| # | Defect | Where | Fixed in |
|---|---|---|---|
| D1 | A stream figure is filed by the thread's saved account or the **current** default, not by the account the process was spawned on. | `daemon/wire-limits.ts:106-112` | PR 1 |
| D2 | A usage-limit stop is parked with no account. The park table has no account column. | `limits/service.ts:108-120`, `db/usage-limits.ts:31`, `db/schema.ts:207` | PR 2 |
| D3 | The paused banner groups by provider only. All Claude accounts share one pause. | `limits/gauge.ts:274-300` (`pausedGroups`) | PR 2 |
| D4 | The "has the limit cleared" check reads the CLI login's figures for every row. | `limits/gauge.ts:256-257` (`freshClearEnd` calls `providerSummary(r.provider)`, default `cli`) | PR 2 |
| D5 | `nearLimit` and `activePauses` (the future spawn guard, ledger N8) read the CLI login only. | `limits/gauge.ts:315-331` | PR 2 |
| D6 | The `get_usage` read merges, and drops `null` windows, so a window the account does not have is never removed. It skips `limits[]`, so the Fable weekly window is missing for a folder account. | `limits/claude-get-usage.ts:32-43`, `:92` | PR 1 |
| D7 | A folder account never gets a plan name. `get_usage` passes `plan = undefined`. Only the token reader reads the profile. | `limits/claude-get-usage.ts:92`, `limits/claude-usage.ts:321-329` | PR 1 |
| D8 | A folder account's identity is `acct:<id>`, not its login. A re-login of that folder into another organization is not noticed. | `daemon/wire-limits.ts:91-99` | Follow-up F1 |
| D9 | Switching a parked thread to another account leaves its park row. It stays "paused" on the old account's limit. Chat has the same gap under `CHAT_ID`. | `sessions/thread-settings-service.ts:235-275` (`switchAccount`), `daemon/wire-limits.ts:192` | PR 2 |
| D10 | The web treats a pause as per provider. Every Claude entry turns red in the sheet and the chip. | `web/src/components/layout/usageGauge.ts:41-43` (`activePaused`), `:75`, `:136`, `:251`, `:288`, `:346` | PR 2 |
| D11 | The banner and its dismiss key are per provider. | `web/src/components/layout/UsageBanner.tsx:21`, `stores/dismissedNotices` | PR 2 |
| D12 | The structured spawn names its account with its own rule (`thread-spawner.ts:890-891`), not the rule the env uses. A thread pinned to a removed account, or a company-model thread, is named wrong. | `sessions/thread-spawner.ts:890-891` vs `auth/accounts.ts:539-542`, `:93-97` | PR 1 |

Not a cause here, but found on the way:

- `account` is shown as `null` in the coordinator's evidence. The summary has no `account` field. It
  sends `accountId` (`cli`, `5c1f2b6d`) and `label`. The internal identity is stripped on purpose
  (`gauge.ts:306`). The per-account keying of snapshots works. The attribution in front of it does not.
- A removed account's snapshot lingers: `claude-code@d701965d` (account `token:16c0ff…`, last figure
  2026-12-10) is still in `usage_limit_snapshots`. It is not shown, because that account is not listed.
- `windowsFromGetUsage` walks every key of `rate_limits`. A key like `extra_usage` that carries a
  `utilization` would be recorded as a window named `extra_usage`. The new parser (2.3) reads only the
  window keys it knows, so this goes away with D6.

### 1.4 Codex "credits 100%" is real

`codex app-server` `account/rateLimits/read` for the CLI login answers `planType: business`,
`individualLimit: { limit: 5000, used: 5000.0, remainingPercent: 0, resetsAt: 1798761600 }`, which is
2027-01-01 00:00 UTC. The 100% is correct.

One small bug: the answer has `credits: { hasCredits: true, balance: null }`, and `codex-poll.ts:124`
turns `Number(null)` into `0`. The sheet shows "0 credits" when Codex gave no balance. It is unrelated to
this change. Follow-up F3.

## 2. Fix design

### 2.1 One rule

Every figure, every stop and every pause belongs to the account **the process ran on**. That is the
account the spawn env was built for. It is never the thread's config read later, and never the current
default. A process that runs on no account (a company-model thread) has no account. Its figures are
dropped and its pause has no account.

### 2.2 One resolver for the account and the env (PR 1, review change 2)

Today the env and the account name come from two rules:

- The env: `AccountsStore.spawnEnv` / `threadEnv` (`auth/accounts.ts:514-572`), through the private
  `accountIdFor` (`:539-542`). It falls back to the default when the saved account no longer exists.
- The name: `thread-spawner.ts:890-891` (`config.accountId`, else the default, else `cli`). It does not
  check the account exists. It names an account for a company-model thread, whose `CLAUDE_CONFIG_DIR`
  `claudeLoginEnv` strips (`thread-spawner.ts:87-98`).

The plan does **not** promote line 890. One call returns both:

1. `AccountsStore.threadLogin(type, config): { accountId: string | null; env: Record<string, string> }`.
   It runs `prepare`, then `accountIdFor` once, then builds the env from that same id (the body of
   `spawnEnv`, given the id). `accountId` is null for a type that is not an account provider.
   `spawnEnv` and `threadEnv` become thin wrappers over it, so their callers do not change.
2. The spawner's wiring `accountEnv(type, config)` (`daemon/build.ts:1002`) becomes
   `accountLogin(type, config)`, returning `{ accountId, env }` with the thread's secret env merged into
   `env`.
3. One spawner function, `spawnLogin(terminal, config, relay)`, used by the PTY spawn
   (`thread-spawner.ts:461`, `:498-500`) **and** the structured spawn (`:890-891`, `:935`):
   - calls `accountLogin`;
   - applies `claudeLoginEnv` to the env;
   - sets `accountId = null` when `isCompanyClaudeThread(type, config)`;
   - sets `accountId = 'cli'` when `harnessFeatures(type).sharedPrettyProcess` (the shared process runs
     on the CLI login, as today).
4. The structured spawn passes `spawnLogin(...).accountId` to `manager.spawn` (replacing `:890-891`).
   Each structured manager already keeps it on its session (`structured/manager.ts:161, 635`,
   `codex-manager.ts:225`, `acp-manager.ts:113`). The `auth_required` naming that uses it today gets the
   same, more correct, answer.

### 2.3 Figures filed by the account on the event (PR 1)

1. In `structured/shared/events.ts:72` the `'rate-limit'` and `'usage-limit'` events get a third argument,
   `accountId: string | null`, from `session.accountId`. Every manager has that field, so no harness test
   is needed. A manager that cannot tell passes null.
2. `wire-limits.ts:106-112` files a `rate-limit` by, in order: the event's account; for Chat,
   `endless.accountOfProcess(id)`. If neither answers, **drop the figure** and log once per thread. Never
   fall back to the thread's config or the current default. A dropped figure costs nothing: the gauge's
   own read refills the account within minutes.
3. A company-model thread's event carries null, so its figure is dropped. Its figures are the relay's,
   not any login's.
4. The PTY path carries no figures (it has no `rate_limit_event`). It needs an account only for its park,
   which is PR 2 (2.6).

### 2.4 `get_usage` parsed from `rate_limits` and recorded as a full read (PR 1, review change 1)

1. Parse `response.rate_limits`. Call it `rl`. Read the windows, `limits[]` and `extra_usage` from `rl`.
   For tolerance, when `rl.limits` or `rl.extra_usage` is absent, read `response.limits` /
   `response.extra_usage` (the shape of the existing test fixture). Feed that object to
   `parseClaudeUsage` (`claude-usage.ts:68`) in place of `windowsFromGetUsage`. Folder accounts then get
   the Fable weekly window and the spend line too.
2. `parseClaudeUsage` reads reset times through `iso()`, which takes ISO strings only. Replace it with the
   `resetMs()` of `claude-get-usage.ts:25-29`, moved to `claude-usage.ts` and shared: a number in seconds
   or milliseconds, or an ISO string. The existing test uses epoch seconds (`resets_at: 1_900_000_000`).
   The `/api/oauth/usage` body sends ISO strings, so the token reader does not change.
3. Record a `get_usage` read with `replace = true`, as the token reader does (`claude-usage.ts:329`). A
   full read lists every window the account has, so a window it omits or nulls is gone. That alone
   removes the wrong `five_hour` from the personal snapshot on the first read after deploy.
4. Keep the "no windows parsed, record nothing" guard (`claude-get-usage.ts:91`). With `replace = true`,
   a malformed or reshaped answer must never wipe windows.
5. The stream path keeps merging. A `rate_limit_event` may carry one window only. After 2.3 it can only
   merge into the right account.
6. The probe path (`claude-probe.ts:67`, a tiny turn) also keeps merging. It reads the stream.
7. No harness rule is added. "This account has no 5-hour window" is a fact of the data. The web already
   draws only the windows a provider entry has.

Dedupe: the review checked that the reset tolerance (`sameWindowMs`) covers figures from the new parser,
so no window pushes twice. A new Fable weekly window for a folder account pushes once, correctly.

### 2.5 Plan names (PR 1)

Order for a Claude account's `plan`:

1. The token reader's profile, as today (`planOfProfile`, `claude-usage.ts:161`).
2. For a folder account (no token): `oauthAccount.planDisplayName` from the folder's `.claude.json`, read
   with the cached reader in `limits/account.ts` (it caches by mtime and size). Fallback:
   `organizationType` through the same `ORG_PLANS` map.
3. Last: `get_usage`'s `subscription_type`, title-cased (`max` -> `Max`, `team` -> `Team`).

`get_usage` passes that plan to `record`.

The account list's own `plan` (`accounts.json`, now the stale `Max_20x`) is refreshed from the same answer
through `AccountsStore.updateClaude` **only when the value differs** (review change 9). `updateClaude`
saves, `save` fires `onChange`, `onChange` calls `usageGauge.accountsChanged()`
(`wire-limits.ts:178`), and that can start another read. An unconditional write would make a read loop.
Today `updateClaude` (`auth/accounts.ts:279-284`) saves on every call. Change it to save only when a
field's value changed, so the guard holds for every caller.
Test: two reads with the same plan write `accounts.json` once and start no third read.

### 2.6 The account of a PTY process (PR 2, review change 3)

A PTY thread's park needs the account its process runs on. A structured thread does not: its event
carries `session.accountId` (2.3).

1. `sessions/running-account.ts`: an in-memory map, `terminalId -> { accountId: string | null, pid }`.
   **PTY path only.** The structured managers use `session.accountId`.
2. The PTY spawn sets it from `spawnLogin(...).accountId` and the pid `ptyManager.spawn` returns.
   **The transport flag (re-check item).** The entry must come from the PTY call, with `pretty = false`.
   PR 1 builds `spawnLogin(type, config, pretty, accountLogin, relay)`, and its `sharedPrettyProcess`
   rule (`accountId = 'cli'`) applies only when `pretty` is true. A CLI-view Codex thread on an added
   account runs on that account, so its park must not be filed under `cli`. PR 2 reads the value only
   from `ptyLogin` (`thread-spawner.ts`, the PTY branch), never from a second call that guesses the
   transport. If PR 1 lands without the flag, PR 2 adds it first. Test: a Codex PTY thread pinned to an
   added account puts that account in the map; a Codex Pretty thread's session says `cli`.
3. The `exit` handler clears it **only when the exit's pid matches the stored pid**. The PTY `exit` event
   already carries the pid (`pty/manager.ts:74`). `switchAccount` kills, then spawns
   (`thread-settings-service.ts:262-273`). A late exit of the old process must not wipe the new entry.
   Note: `pty/manager.ts:70-71` already drops an exit of a process replaced under the same id. The pid
   check costs one comparison and does not depend on that.
4. A PTY process does not outlive a daemon restart (open question 1, answered in section 8), so an empty
   map at boot is correct.

### 2.7 Parks per account (PR 2)

1. Migration: `ALTER TABLE usage_limit_parks ADD COLUMN account_id TEXT` (same pattern as
   `db/schema.ts:458-466`). Null means "no account".
2. `UsageLimitService.park(terminalId, provider, limit, accountId: string | null)` stores it
   (`limits/service.ts:108`). `ParkRow` gets `account_id: string | null`.
3. Each park site passes its account:
   - structured: `sessions/harness-registry.ts:73-74`, from the event's third argument;
   - PTY: `daemon/wire-pty.ts:182-185`, from the running-account map;
   - **Chat**: `daemon/wire-limits.ts:192`, from `endless.accountOfProcess(id)` (review change 6).
4. The stagger between wakes (`service.ts:157-159`) keys on `provider|account_id`. Two accounts' threads
   do not wait on each other.
5. `gauge.ts` `pausedGroups` groups by `provider|account_id`. `PausedGroup` gets `accountId: string | null`
   and `label: string | null` (from `accountRefs()`).
6. **A park with no account gets its own group** (review change 7). Its key is `provider|` (empty
   account). It has `accountId: null` and no account name. It is never folded into `cli`. A company-model
   thread's pause, and a backfilled row whose account is unknown, land here.
7. `rowEnd` / `freshClearEnd` read the row's own account: `providerSummary(r.provider, r.account_id)`.
   A row with no account has no figures to read, so it ends at its stored reset time only.
   **The null short-circuit (re-check item).** `providerSummary(provider, accountId = 'cli')` defaults
   its account. Passing `r.account_id ?? undefined` would read the CLI login's figures for a row with no
   account, the D4 bug again. So `rowEnd` returns right after its two existing checks:

   ```ts
   if (r.resets_at !== null) return r.resets_at;
   if (r.cleared_at !== null && r.cleared_at > r.detected_at) return r.cleared_at;
   if (r.account_id === null) return null; // no account, no figures: the end is unknown
   const end = this.freshClearEnd(r);
   ```

   `freshClearEnd` takes `accountId: string` (not optional), so the compiler refuses a null. Test: a
   no-account row with no reset time stays active while the CLI login reads clear.
8. `nearLimit(provider, accountId)` and `activePauses(provider, accountId?)` take the account. Callers that
   mean "the account a new thread would use" pass the default. With no account given, `activePauses`
   returns every row of the provider, as today.
9. Switching a parked thread's account (D9) ends the pause on the old account and resumes the thread on
   the new one (N43 A). Chat's account change (`endless.setChatSettings` with `accountId`) does the same
   for the `CHAT_ID` row. Section 2.8.

### 2.8 N43 decided A: a switched paused thread resumes at once (PR 2)

Today `switchAccount` (`thread-settings-service.ts:235-271`) leaves the park row alone (D9). Chat's
account change calls `onOwnerAction`, which removes the `CHAT_ID` row and resumes nothing
(`endless/service.ts:631-635`, `wire-limits.ts:190`).

**One service method for both.** `UsageLimitService.reassign(terminalId, accountId, opts)`:

1. Compare and set: `UPDATE usage_limit_parks SET ... WHERE terminal_id = ? AND state IN ('parked',
   'capped') AND account_id IS NOT ?`. No row matches: return false and change nothing. That makes a
   second call a no-op (section 2.9, idempotence).
2. The row becomes: `account_id` the new account, `state` parked, `wake_at` now plus `opts.wakeInMs`,
   `attempts` 0, `resets_at` null, `parsed` 0, `cleared_at` null, `detected_at` now. `parked_at` stays,
   so the banner's episode does not restart.
   - `attempts` 0: the switch is the owner's own act, like a message, which today ends the chain.
     The retry cap (5) then counts wakes on the new account only.
   - `resets_at` null: the old account's reset says nothing about the new one. Until the wake,
     `rowEnd` reads the new account's figures (2.7 step 7).
3. The thread's paused label changes (re-check item, below).
4. `changed()` fires, so the gauge broadcasts.

The next `tick` wakes the row through the existing path (`wakeDue`, `service.ts:149-183`). So the
`RESUME_TEXT` send, the attempt count, the stagger, the note to Chat and Chat's busy check all apply. No
new send. The stagger keys on `provider|account_id` (2.7 step 4), so moved rows wake 20 s apart on the
new account.

`opts.wakeInMs`: 15 s by default (`moveWakeMs`, a service option). A PTY thread was just killed and
spawned again. Typing the resume text before its TUI is ready loses it. The implementer checks whether
the PTY spawn has a "ready" signal (the boot-resume path types into a new TUI too) and uses it if it
exists; otherwise the 15 s delay stands. A structured send relaunches its process on its own, so the
delay costs it nothing.

**The paused label (re-check item).** A parked thread shows status `scheduled` with the label
`markPaused` gave it, "Paused: session limit, resumes 8:10 PM", and `config.scheduledWake` holds the
same text (`status/service.ts:477-491`). Nothing clears `scheduledWake` today. Under N43 that label is
wrong the moment the thread moves.

- `reassign` calls `markPaused(id, 'Resuming on <account label>')`. The wake's send flips the thread to
  working (structured: its stream; PTY: `wakeWorkingMarker`), which ends `scheduled`.
- A new dep, `clearPaused(terminalId)`, for a pause that ends with no wake. The wiring sets the status
  to `waiting` through `StatusService.setTerminalState` and deletes `config.scheduledWake` with one
  `configStore.patch`. **It must not fire the thread-settled hook**: that would send a coordinator a
  false "finished" notice. The implementer confirms `setTerminalState` fires no settled listener, and a
  test asserts no completion notice. `removePark` calls `clearPaused` only when the removal is a move
  that cannot wake (below). Other removals keep today's behavior.
- The wake path clears `scheduledWake` too, once the send succeeds. A stale key misleads any later
  "resumes when..." tooltip.

**The switch.** `ThreadSettingsService.switchAccount` gets a wiring hook, `usageLimits.accountSwitch`:

1. Before the kill: `usageLimits.beginMove(terminalId)` when the thread has a park row in `parked` or
   `capped`. While a terminal is moving, `onTurnSettled` and `onTurnEnded` ignore it. The kill of the
   old process can raise a settle or a failure for it, and `onTurnSettled` removes a row in any state.
   `onStopped` and `onUserMessage` still act: they are the owner's own acts.
2. The early return `config.accountId === accountId` (`:247`) is skipped when a park row exists on
   another account. Example: `c772079f`, whose pin moved before PR 2 while its row was left behind.
   The thread then restarts on the account it is pinned to.
3. After the spawn: `reassign(terminalId, accountId)`. The moving mark stays until the wake is sent or
   the row is removed.
4. **A thread that cannot be woken.** A PTY thread whose process was not running is not restarted by
   `switchAccount` (`:266-269`), and a PTY wake into no process throws (`thread-messages.ts:181`). For
   it, the row is removed and `clearPaused` runs. The thread shows as waiting, and the owner starts it.
   The move reports it as "not running".

**Chat.** `setChatSettings` with a changed `accountId` stops calling `onOwnerAction` for the account
part. It calls a new hook, `onAccountChanged(effective)`, wired to `usageLimits.reassign(CHAT_ID,
effective)`. `effective` is the new pin, or the default when the pin is cleared. A Chat turn is a new
process each time, so there is nothing to kill. The busy check at wake still applies.

### 2.9 N47 decided A: offer to move paused agents to the new default (PR 2)

N46 is the context. When an account runs out, the owner makes another account the default, then
restarts each paused agent by hand so it continues. N47 A: Dispatch offers one tap, "Move N paused
agents to <account> and resume?", in Settings and on the paused banner. Nothing moves without the tap.

#### 2.9.1 Which agents qualify

The offer is computed from state, per account provider, every time the summary is built. A paused agent
qualifies when all of these hold:

1. Its park row is `parked` or `capped`. A `woken` row is already resuming.
2. Its `account_id` is a listed account of the same provider, and **not** the provider's current
   default. A row with no account (a company-model thread, an unknown backfill) never qualifies: it may
   already be on the default.
3. The thread's harness has the `accounts` feature, and it is a thread, a Control Plane or Chat.
4. It passes the pinned rule (owner decision UM-5, below).

**Pinned or following.** Since #236 (4.27.1) every new thread saves the account it starts on
(`thread-spawner.ts:330-352`, `accountAtStart`). Only older threads and Chat with no account set still
follow the default. So "pinned" covers nearly every paused agent, and a rule that skips pinned threads
would move almost nothing. Dispatch also cannot tell a pin the owner chose from a pin it saved at
start: both are `config.accountId`. The plan builds the recommendation, UM-5 A: **pinned and following
agents both qualify**. A move pins the agent to the new account (`switchAccount` writes
`config.accountId`), so it stays there after the old account resets.

Because the rule reads state, the offer also covers a thread still pinned to the old account that pauses
after the default changed. It also covers a thread pinned on purpose to a third account. The offer lists
every agent by name, so the owner sees what moves before the tap.

**Coordinators and Chat.**

- A Control Plane thread (`role: 'coordinator'`) parks through its structured manager like any thread
  (`harness-registry.ts:73-74`). It moves through `switchAccount` like any thread. The restart goes
  through the governed spawn, so its persona and tool policy apply as on any restart. Test it.
- Chat's row is `CHAT_ID`. It qualifies only while Chat runs on the provider of the row (Chat on Codex
  runs on the Codex CLI login, `endless/service.ts:604`). Following the default: the move only
  reassigns the row. Chat's next turn starts on the new default by itself. Pinned to the old account:
  the move sets Chat's account to the new default through `setChatSettings`, which reassigns (2.8).

#### 2.9.2 Harness neutrality

The rule reads the provider table and the harness feature flags only. No `type === ...` test anywhere,
core or web. Each thread is checked per flag:

| Check | Source | A thread that fails it |
|---|---|---|
| The harness has accounts | `features.accounts` | is not listed |
| The conversation survives the switch | `features.accountSwitchResumes`, and `conversationStays(...)` as `switchAccount` uses it | is **skipped**, reason "would start a new conversation" |
| A shared Pretty process can run on the target | `features.sharedPrettyProcess` with a structured transport: only `cli` | is **skipped**, reason "Pretty runs on the CLI login only" |

What that means today, from the flags, not from a list:

- **Claude** threads and Chat move.
- **Grok** threads move (`accountSwitchResumes: true`).
- **Codex** CLI threads are skipped (their session lives in the old `CODEX_HOME`). Codex Pretty threads
  move only when the new default is `cli`. A Codex offer often has no movable agent, so it is not shown.
- **Antigravity** threads are skipped until its C1 test sets `resumeSurvivesSwitch`.

A new harness gets the feature by setting its flags. No change to the offer code or the views.

Moving a thread with a fresh conversation is not offered. A one-tap mass move that silently drops each
thread's context and then types "Continue where you left off" would do harm. The owner can still use
"Switch account..." on one thread, which warns first (`AccountSwitchModal.tsx:71`).

#### 2.9.3 The summary carries the offer

`UsageSummary` gets `moveOffers?: MoveOffer[]`, built in `gauge.ts` beside `pausedGroups`:

```ts
interface MoveOffer {
  provider: string;            // terminal type, e.g. 'claude-code'
  to: string;                  // the provider's default account id
  toLabel: string;             // its label, with the N44 plan rule
  threads: { terminalId: string; label: string; fromAccountId: string }[]; // movable, Chat as CHAT_ID
  skipped: { terminalId: string; label: string; reason: 'new-conversation' | 'pretty-cli-only' }[];
  blocked: { until: number | null } | null; // the target is at its limit (2.9.5)
  key: string;                 // `${provider}|${to}|${latest parked_at}`: the dismiss key
}
```

- An offer is sent only when `threads` is not empty.
- The gauge needs to know the movable rule's inputs. It gets a dep, `moveCandidates(provider)`, built in
  `wire-limits.ts` from the accounts store, the terminals table, `harnessFeatures`, and Chat's settings.
  The gauge stays free of session code.
- A default change saves `accounts.json`, `onChange` calls `accountsChanged()`, and the summary
  broadcasts (3.3). So the offer appears the moment the owner taps "Make default".
- An older web ignores the field.

#### 2.9.4 The move

`limits/move-paused.ts`, `createPausedMover(deps)`, built in `wire-limits.ts`. Route:
`POST /api/usage-limits/move-paused` with `{ provider, to }` (`routes/usage-limits.ts`).

1. Refuse with 409 when `to` is not the provider's default **now**. The default changed between the
   render and the tap: "The default account changed. Look at the offer again."
2. Refuse with 409 when the target is blocked (2.9.5). Nothing moves.
3. Recompute the candidates from the DB. Never trust a list from the client.
4. For each thread, in `parked_at` order: `await sessionService.switchAccount(id, to)`. Section 2.8 does
   the rest: the moving mark, the restart, `reassign`, the label, or the "not running" removal. For Chat:
   the Chat path in 2.9.1.
5. A failure on one thread is caught and reported. The others still move. A failed thread keeps its old
   row, so it stays on the next offer.
6. Answer `{ moved: string[], notRunning: string[], skipped: [...], failed: { terminalId, error }[] }`.

The wakes go through `tick`, staggered per target account (2.8). The tick runs every 30 s and wakes one
row per account per tick, so five moved threads wake over about 2.5 minutes. They never land on the new
account as a burst.

#### 2.9.5 When the new account is at its limit too

The gauge gets `limitedNow(provider, accountId): { until: number | null } | null`. The target counts as
limited when either holds:

- it has a park row in `parked` or `capped` whose `rowEnd` is null or in the future; or
- a live counted window of its snapshot is at 100% or more (`raw`, unrounded, as `freshClearEnd`
  compares).

`until` is the latest known end, or null.

- Limited: the offer is sent with `blocked`. The banner shows no move button. Settings shows the offer
  greyed: "Personal Ultra is at its limit too, until 9:40 PM. Nothing was moved."
- The route refuses a blocked target (2.9.4 step 2). The check runs again at the tap.
- Near the limit (`nearLimit`, over the warn percent): the offer shows a warning line, and the tap
  still works.
- Unknown (no figures): the move goes ahead. If a moved thread hits the limit on the new account, it
  parks there with that account's reset, through the normal path. The row is then on the default, so
  it does not qualify again. No loop.

#### 2.9.6 Idempotence, a tap made twice

- **Sequential.** The second call recomputes the candidates. The moved rows now hold `account_id = to`,
  so they do not qualify. The call moves nothing and answers `moved: []`.
- **Concurrent.** The mover keeps one in-flight promise per provider. A second call while one runs
  waits for it and returns its answer. It starts no second switch.
- **Per row.** `reassign` is a compare and set on `account_id` (2.8 step 1). `switchAccount` returns
  early for a thread already pinned and restarted on `to` with no other-account row.
- **Web.** The button is disabled from the tap until the answer, as other async buttons are.
- **Two devices.** The route rules above cover them. The second device's tap answers `moved: []`, and the
  broadcast summary has no offer left.

#### 2.9.7 What the owner sees after the tap

- Settings: the offer row turns into a one-line result, "Moved 4 agents to Personal Ultra. 1 was not
  running." It stays until the next summary that has no offer.
- Each moved thread shows "Resuming on Personal Ultra", then works.
- Chat gets the existing per-wake note, "[name] resumed after the session limit (attempt 1 of 5)".
  The note's text is unchanged; the move adds no new note.

## 3. UI with two Claude accounts (PR 2)

Everything below reads the summary's entries by `provider` + `accountId` and their flags. No view tests a
harness type.

### 3.1 Labels (N44 decided: B, use the plan)

- An entry is named `entryName` (`usageGauge.ts:108`): the tool, plus the account label when the tool has
  more than one entry.
- **N44.** When a tool has more than one account, and the CLI login still has its default label
  (`auth/accounts.ts:89`, "CLI login (this computer)"), and its plan is known, the CLI login is named by its
  plan: "Claude · Team" beside "Claude · Personal Ultra". The daemon sets the entry's `label` in the
  summary (`gauge.ts`, where `accountRefs()` meets the snapshot's plan). Pushes then use it too. A label the
  owner set is never replaced. With one account, the label is unchanged.
- The plan shows beside the label as today: "Team", "Ultra". When the label already is the plan, the
  plan is not shown twice.
- No dependency on N42 or N43. It can land first in PR 2.

### 3.2 Windows

- The personal card shows Weekly and Fable weekly. No 5-hour row, because the account reports none.
- The rail chip's text lines (`chipModel`, `usageGauge.ts:83`) leave out "Session (5h)" when the picked
  entry has no `five_hour` window, instead of showing `–`. `–` stays for a window that exists but has no
  current figure.
- `accountUsageMeta.ts:48-50` already skips a missing window.

### 3.3 Which entry drives the chip (N42 decided: B, the default account)

Today the chip takes the worst entry over every account (`chipModel` score, `usageGauge.ts:75`), and the
overall tone is red if any ring is paused (`chipTone`, `usageGauge.ts:366-370`). With the Team login
paused, that stays red even when every new thread goes to the personal account.

The owner switches the default when an account runs out (N42, N46). So the chip follows the default
account, and it follows a change of default at once. One web function, `chipEntry`:

- **N42 B, built.** The tool's default account. Needs the daemon to say which entry is the default
  (review change 8):
  - `SummaryProvider` gets `isDefault?: boolean`. `AccountRef` gets it from `accounts.defaultId(p)`.
  - A default change saves `accounts.json`, which fires `accountsChanged()`, which flushes a summary.
    `send()` drops a payload equal to the last one (`gauge.ts:789-791`). The key includes `providers`, so a
    changed `isDefault` makes a new key and broadcasts. Test it: a default change with no figure change
    sends a summary.
  - An entry from an older daemon has no `isDefault`. The web then falls back to the worst entry of the
    tool, today's rule, now per account.
- The overall tone (`chipTone`) follows the picked entries, so a paused account that is not the default
  no longer turns the whole chip red. Its own ring in the sheet still is red, and the banner still lists
  it.

These also hold:

- `activePaused` returns `provider|accountId` keys. A pause reddens only its own account's ring, row and card.
- A paused group with `accountId: null` reddens no account ring. It shows in the banner only.
- `chipRings` drops its "CLI login only" special case (`usageGauge.ts:345-346`).
- A paused account with no figures still gets a ring (today's fallback at `usageGauge.ts:357-361`), keyed
  by its account.
- A summary from an older daemon has no `accountId` on a paused group. The web reads it as the whole
  provider paused, the behavior of today.

### 3.4 The paused banner

- One line per paused group. With one account of a tool, the text is unchanged ("Claude agents paused:
  session limit, resumes 8:10 PM (2 threads)").
- With more than one, the line names the account: "Claude · Team agents paused: session limit, resumes
  8:10 PM (2 threads)".
- A group with no account names no account: "Claude agents paused: ...". If the tool also has named
  groups, it says "Claude (no account) agents paused: ...", so the two lines differ.
- Click opens that group's first paused thread.
- The × hides that group's line only. The dismiss key becomes `provider|accountId`, and `provider|` for
  the no-account group. An old key (`provider`) reads as `provider|cli`.

### 3.5 Pushes

Already per account (`gauge.ts:390-400`, tag `usage-<provider>-<accountId>-<type>`). With 2.3 in place a
push can only name the account that crossed. The alert keys do not change in this plan (section 4).
The move offer (3.6) sends no push. The owner is in Settings when the default changes.

### 3.6 The move offer (N47)

The web reads `summary.moveOffers` (2.9.3). It shows an offer by its fields alone, with no harness test.
Labels come from the offer (`toLabel`, thread labels). The tool's name comes from the provider table.

**On the paused banner** (`UsageBanner.tsx`). The banner line of a paused group whose account appears as
a `fromAccountId` in an offer gets one button between the text and the ×. The button reads "Move to
Personal Ultra". The existing line stays as it is: its text button opens the thread, and the × hides
the line. The new button uses the same row and the same small-button style as the ×, with a label.
With a narrow layout (`compact`) it wraps under the text. The line text does not change.

- Tap: `POST /api/usage-limits/move-paused`. The button shows a spinner and is disabled until the
  answer. A 409 shows its message in the line for a few seconds.
- A `blocked` offer shows no button on the banner. Settings explains why.
- The offer's count can span several paused lines (two old accounts). The button moves every agent in
  the offer, so its label names the count when it is more than the line's own: "Move all 5 to
  Personal Ultra".

**In Settings → Accounts** (`AccountsSection.tsx`). At the top of the tool's account list, a
`SettingsGroup` with one `SettingsRow`:

- Title: "4 agents are paused on Team".
- Hint: the thread names, as the remove confirm lists them (`removeMessage`, six names, then "and N
  more"), and one line per skipped reason ("1 Codex thread stays: moving it would start a new
  conversation").
- Control: a solid button "Move to Personal Ultra and resume", and a ghost button "Not now".
- `blocked`: the solid button is disabled, and the hint says "Personal Ultra is at its limit too, until
  9:40 PM."
- After the tap: the result line of 2.9.7.

The group appears right after "Make default", because the default change broadcasts a summary with the
offer (2.9.3).

**Not now and the ×.** "Not now" stores the offer's `key` in `dismissedNotices` (a new scope,
`usage-move`). The banner button hides too. A new pause or another change of default makes a new key, so
the offer comes back. The banner's × keeps its own key (3.4) and hides the whole line, button included.
Nothing moves either way.

## 4. Migrations

### 4.1 PR 1: the snapshot cleanup (review change 4)

`LimitSnapshots` reads both blobs into memory in its constructor (`snapshot.ts:100-103`), built at
`wire-limits.ts:86`. A rewrite of `app_state` behind it is lost at the next `record`. So the cleanup runs
**through the live `LimitSnapshots`**, right after it is built and before any reader, listener or manager
event is wired (all of them register below line 86, and boot is synchronous up to there).

One boot step, `migrateLimitSnapshots(limitSnapshots, accounts, db)`, guarded by the app_state flag
`usage_limit_multi_account_v1`:

1. **Backup.** Copy the two blobs (`KEY`, `HISTORY_KEY`) to `<key>.bak.multi-account-v1`, only when that
   backup key is absent. Two rows. Never read again by code. A later release can drop them.
2. **Forget misfiled figures.** For each added Claude account (`accounts.list('claude')` minus `cli`),
   call `limitSnapshots.forget('claude-code', id)`. This drops the snapshot **and** its history. The Team
   weekly samples went in with the `five_hour` one (1.2 step 6), so dropping only `five_hour` is not enough.
   The next read refills it: `get_usage` for a folder account, the probe for a token account.
   Cost: the added accounts' forecast history starts over. A forecast needs a few samples, so it is blank
   for a short while.
3. **Orphans.** Delete snapshot and history keys whose account is no longer listed (today
   `claude-code@d701965d`):
   - only when the accounts list loaded whole (`AccountsStore.listed`, private today: add a read-only
     `loadedWhole(provider)`);
   - only for a provider that is an account provider (`ACCOUNT_PROVIDER_SPECS[*].type`). Any other key is
     kept;
   - never the bare provider key (`cli`).
   `LimitSnapshots` gets a `keys(): { provider: string; accountId: string }[]` for this. The delete goes
   through `forget()`.
4. Set the flag. Every step is safe to run twice.

No alert key changes. The wrong key `claude-code|acct:5c1f2b6d|five_hour|1797883800000` has already
pushed, and it expires at its reset (`gauge.ts:358`).

Downgrade: an older daemon reads the cleaned blobs. It shows the added accounts' figures as missing until
their next read. No data loss, and the backup holds the old blobs.

### 4.2 PR 2: the park column

1. `ALTER TABLE usage_limit_parks ADD COLUMN account_id TEXT`.
2. **Backfill** each row (review change 4): the thread's saved `config.accountId` when that account is
   still listed; Chat's row from Chat's saved account setting the same way; otherwise null (unknown).
   No "running process" lookup: the running-account map is empty at boot.
   A non-account provider's row stays null.
   The guess is wrong for a thread whose account was switched after it parked (today `c772079f`). Rows
   live a few hours at most. Say so in the release note.
3. **Web.** Dismissed-banner keys `provider` are read as `provider|cli`. No stored rewrite.

Downgrade: an older daemon ignores the column.

## 5. Tests

Run the touched files, then the full suite once. Output to a file, then read the file.

### 5.1 PR 1

- `limits/claude-get-usage.test.ts`:
  - The real `get_usage` bodies from 2026-12-21, **with the `rate_limits` nesting**, for both accounts.
    Ultra records `seven_day` and `seven_day_fable`, no `five_hour`, plan "Ultra". Team records
    `five_hour` 100%, `seven_day`, Fable. The read replaces.
  - A numeric `resets_at` (epoch seconds) and an ISO one both parse.
  - The old fixture shape (`limits` beside `rate_limits`) still parses.
  - An `extra_usage` key inside `rate_limits` is not recorded as a window.
  - An answer with no window parsed records nothing and wipes nothing.
- `limits/claude-usage.test.ts`: `parseClaudeUsage` with a numeric `resets_at`.
- `limits/snapshot.test.ts`: a `replace` read with `five_hour: null` removes a stored `five_hour`.
- New `tests/daemon/wire-limits-attribution.test.ts` (or extend `tests/endless/chat-account.test.ts`):
  - The regression of 1.2. A thread with no saved account spawns on `cli`. The default changes to an added
    account. A `rate_limit_event` from the old process is filed under `cli`.
  - An event with no account is dropped, never filed under the default.
  - A thread pinned to a **removed** account files under the account its env used (the default).
  - A **company-model** thread's figure is dropped.
  - Chat's figure files under Chat's process account.
- `auth/accounts.test.ts`: `threadLogin` returns the same id the env was built for, for a saved account,
  a removed one, no saved one, and a non-account type.
- `sessions/thread-spawner` tests: `spawnLogin` gives null for a company thread and `cli` for a shared
  Pretty process. The structured spawn passes it to `manager.spawn`.
- `limits/claude-get-usage.test.ts` or `auth/accounts.test.ts`: two reads with the same plan write
  `accounts.json` once and start no third read (the no-loop test).
- New `limits/snapshot-migration.test.ts`: the migration run against a **live `LimitSnapshots`**, then a
  `record`, then a new `LimitSnapshots` on the same DB (a reload). The forgotten accounts stay forgotten,
  the recorded figure is there, the backup holds the old blobs, an orphan of an account provider is gone,
  a key of a non-account provider is kept. Run twice: same result.

### 5.2 PR 2

- `sessions/running-account.test.ts`: set, then a **late exit of the old pid after a switch** does not
  clear the new entry. An exit with the matching pid clears it.
- `limits/service.test.ts`: `park` stores the account, null included. The stagger is per account.
- `limits/gauge.test.ts`: two accounts, one paused. `pausedGroups` gives one group per account. A row with
  no account is its own group with `accountId: null`, never `cli`. `freshClearEnd` reads the row's
  account. A clear figure on account B does not end account A's pause. `nearLimit` and `activePauses` per
  account. A default change with no figure change broadcasts (the `isDefault` flag). N44: the CLI login
  with its default label and a known plan is labeled by the plan when a second account exists, and keeps
  its label when it is alone or renamed.
- Park sites: a company-model thread's park has no account. **Chat's park carries Chat's account.** A PTY
  park carries the running-account map's account.
- `db/usage-limits-migration.test.ts`: the column add and the backfill (saved account, removed account,
  no account, Chat), run twice.
- `sessions/running-account.test.ts` or the spawner tests: the transport flag. A Codex PTY thread pinned
  to an added account puts that account in the map. A Codex Pretty thread's session says `cli`.
- `limits/gauge.test.ts`, the null short-circuit: a no-account row with no reset time stays active
  while the CLI login reads clear. A no-account row with a reset time ends at it.
- `limits/service.test.ts`, `reassign` (N43):
  - the row takes the new account, `parked`, attempts 0, `resets_at` null, wake in `moveWakeMs`;
    `parked_at` is kept;
  - a second call with the same account returns false and changes nothing;
  - a `capped` row is reassigned and woken too;
  - the label becomes "Resuming on <account>", and the wake's send clears `scheduledWake`;
  - while moving, `onTurnSettled` and `onTurnEnded` leave the row; `onStopped` and `onUserMessage`
    remove it;
  - two reassigned rows on one account wake a stagger apart; a row on another account is not held back.
- `sessions/thread-settings-service` tests (N43):
  - switching a parked thread's account resumes it on the new account through the wake path;
  - a settle raised by the kill does not remove the reassigned row (reproduce it with the fake manager);
  - a thread whose pin already names the target, with a row on another account, still restarts and
    reassigns (the `c772079f` case);
  - a PTY thread with no process: its row is removed, `clearPaused` runs, and no completion notice goes
    to a coordinator;
  - Chat's account change reassigns `CHAT_ID` to the new pin, or to the default when the pin is
    cleared. It no longer removes the row.
- New `limits/move-paused.test.ts` (N47), with a real DB, fake managers and a fake `switchAccount`:
  - which agents: rows paused on a listed non-default account qualify, pinned and following (UM-5 A);
    a row on the default, a no-account row, a removed account's row and a `woken` row do not;
  - a Control Plane thread moves, and its respawn is governed;
  - Chat following the default: the row is reassigned and no setting is written. Chat pinned to the old
    account: its account becomes the target;
  - the flags: `accountSwitchResumes: false` is skipped as "new-conversation"; a shared Pretty thread
    with a non-`cli` target is skipped as "pretty-cli-only"; both use a made-up harness entry in the
    test, not a real type name, so the test proves the rule reads flags;
  - a target that is not the default now answers 409 and moves nothing;
  - a limited target (a live paused row, or a live counted window at 100%) gives `blocked` and a 409,
    and moves nothing; a near-limit target still moves;
  - a target with no figures moves; a moved thread that hits the limit parks on the target and does not
    qualify again;
  - idempotence: a second call moves nothing; two calls at once run `switchAccount` once per thread;
  - one thread's switch throws: the others move, the failed one keeps its row and stays in the offer;
  - the answer lists moved, not running, skipped and failed.
- `limits/gauge.test.ts`, the offer: `moveOffers` appears after a default change with no figure change,
  and the broadcast goes out; no offer when nothing is movable; the `key` changes on a new pause and on
  another default change.
- `tests/routes/usage-limits-keys.test.ts`: the summary's `paused[]` carries `accountId` and `label`;
  `providers[]` carries `isDefault`; `moveOffers[]` has the 2.9.3 shape. The POST route validates its
  body and answers 409 for a stale default.

Web:

- `layout/usageGauge.test.ts`: `activePaused` per account; `chipRings` reddens only the paused account; a
  no-account group reddens no ring; `ringModels` and `usageTables` paused per entry; the chip follows
  the `isDefault` entry (N42 B), and a paused non-default account leaves the chip's tone alone; the
  fallback to the worst entry when no entry has `isDefault`; no 5h line for an entry without
  `five_hour`. **A summary from an older daemon with no `accountId` on a paused group still renders**,
  as the whole provider paused.
- `layout/UsageBanner.test.tsx`: two lines for two paused accounts; a no-account line; per-account
  dismiss; an old provider-only dismiss key still hides the CLI login line. The move button: shown on the
  line of a `fromAccountId`; absent for a `blocked` offer; disabled while the POST runs, so two taps send
  one request; "Not now" in Settings hides it; a new `key` shows it again.
- `settings/AccountsSection.test.tsx`: the offer group appears after "Make default" when the summary
  carries an offer; names and skipped reasons in the hint; the blocked text; the result line after the
  tap; "Not now" stores the key.

### 5.3 End to end

The gate is the in-process wiring test in 5.1 (fake managers, a real DB, the real `wire-limits`). The
`verify` skill's isolated daemon has a fake HOME and no Claude login, so it cannot produce a real
`rate_limit_event`. Use it for what it can check: the summary shape over HTTP, and the PR 1 migration run
on a copy of the live `app_state` rows put into the fake HOME's DB. A fake `claude` shim on `PATH` that
replays a recorded stream is possible but costs more than it proves. Not planned.

## 6. Order of work: two PRs (N45 decided: A)

Process (ledger N14): each PR is a non-trivial code PR in the dispatch repo. Each gets two independent
reviewers who are not the build thread, a Fable code-reviewer and a GPT 6 Astra reviewer on the Codex
harness, then a fix pass on their findings, before merge.

### PR 1: attribution

No schema change. No web change. Independent of N42 and N43. It fixes the wrong 5-hour figure the owner
reported.

1. `AccountsStore.threadLogin`, the `accountLogin` wiring, and `spawnLogin` in the spawner. Both
   transports use it. (2.2)
2. The account on the `rate-limit` and `usage-limit` events, from `session.accountId`. (2.3 step 1)
3. Attribution in `wire-limits.ts`: the event's account, Chat's process account, else drop. Regression
   test first. (2.3 steps 2-3)
4. `get_usage` parsed from `rate_limits`, shared `resetMs`, recorded with `replace = true`. (2.4)
5. Plan names, and the `accounts.json` plan write only on a change. (2.5)
6. The snapshot cleanup through `forget()`, with the backup. (4.1)
7. Release note.

### PR 2: per-account pauses, resume on switch, and the move offer

N42 (B), N43 (A), N44 (B) and N47 (A) are decided. UM-5 (which pinned agents move) is open. The plan
builds its recommendation, A, and the rule is one function (`qualifies` in `move-paused.ts`), so B or C
changes that function and its tests only. PR 2 starts after PR 1 merges, on a branch from `main`.

1. The running-account map, PTY path only, pid-guarded clear, filled from the PTY `spawnLogin` call
   (`pretty = false`). (2.6)
2. The park column, its backfill, `park(..., accountId)`, the three park sites with Chat, the stagger
   per `provider|account_id`. (2.7 steps 1-4, 4.2)
3. Gauge per account: groups, the no-account group, the clear check with the null short-circuit, the
   spawn-guard helpers, `limitedNow`, the `isDefault` flag, the N44 label. (2.7 steps 5-8, 2.9.5, 3.1,
   3.3 flag)
4. N43: `reassign`, the moving mark, `clearPaused`, the `switchAccount` hook, and Chat's account change
   through `onAccountChanged`. (2.7 step 9, 2.8)
5. Web: per-account pause keys, rings, banner lines and dismiss keys, the 5h line, labels, and
   `chipEntry` on the `isDefault` entry (N42 B). (3.1 to 3.4)
6. N47 core: the candidate rule with its flag checks, `moveOffers` in the summary, the mover and its
   route. (2.9)
7. N47 web: the banner button and the Settings group. (3.6)
8. Release note. It says: the chip follows the default account; switching a paused thread's account
   resumes it; the move offer; which harnesses' threads it skips and why; the backfill guess of 4.2.

Steps 1 to 5 can be reviewed as one unit before steps 6 and 7. The N14 reviews run once on the whole PR.

### Follow-ups, not in either PR

- **F1. A folder account's identity (D8, was section 2.6).** `limitAccount('claude-code', id)` for an
  account with a `configDir` would become `claudeAccountId({ CLAUDE_CONFIG_DIR: dir })`, so a re-login
  into another organization starts a fresh snapshot. Removed from this change: it is not a cause of the
  bug, and it is most of the migration and all of the alert-key risk. **Hazard to design around:**
  `readId` returns `''` on any failed read (`limits/account.ts:22`). The identity would then flip to
  `acct:<id>`, `snapshots.get` returns null, the next `record` starts a fresh snapshot, and every alert key
  misses, so the owner gets every push again. F1 must hold the last good identity and ship with a
  no-second-push test.
- **F2. The sign-in access card in views.** `UsageRings.tsx:287` and `:298-300` test
  `provider === 'claude-code'`, which breaks the AGENTS.md rule. Move it to the `usageAccess` flag the
  account view already carries (`auth/accounts.ts:56`). Its own commit or PR.
- **F3. Codex null balance (1.4).** `hasCredits: true, balance: null` must give no balance, not 0
  (`codex-poll.ts:124`). Test in `limits/codex-poll.test.ts`.
- **F4. Codex refresh attribution (`gauge.ts:661`).** Out of scope. `accountIdOf(row.config)` (saved
  account, else `cli`) is the D1 pattern for Codex. It can only miss a figure, never misfile one: the
  refresh looks for the session file under that account's own folder (`codexRootsFor`), and a session id
  run under another folder is not found there. Fix it with the session's account when a Codex thread
  shows missing figures.
- **F5. Pin older threads.** Older threads with no saved account still move with the default (#236's
  known limit). Saving their account at the next start is a separate question.

## 7. Risks

- Dropping a figure with no known account (2.3) can leave an account with no stream figures for a thread
  type that never says its account. Every manager has `session.accountId`, and the gauge's reads cover
  each account on their own. Low risk.
- `get_usage` is marked Experimental in the CLI schema. With `replace = true`, a reshaped answer must not
  wipe windows. The "no windows parsed, record nothing" guard stays, and a test covers it. A reshaped
  answer that still parses some windows but drops one would remove that window until the next stream
  figure. Accepted: a missing figure is better than a wrong one.
- The PR 1 cleanup loses the added accounts' forecast history. It refills from reads.
- Between PR 1 and PR 2, a pause still reddens every Claude entry (D3, D10). PR 1 does not make this
  worse.
- **PR 2, a settle during a move.** The kill inside `switchAccount` can raise a settle or a failure for
  the old process, and `onTurnSettled` removes a row in any state. The moving mark (2.8) covers it.
  If the mark is missed, the thread is restarted on the new account but not woken. That is the old
  behavior, not a wrong send. A test reproduces the settle.
- **PR 2, a PTY wake too early.** A resume typed into a TUI that is not ready is lost, and the row then
  waits for the turn-end signal that never comes. `moveWakeMs` (15 s) or a ready signal covers it. If it
  still happens, the thread waits for the owner, and any message from the owner ends the pause.
- **PR 2, a mass move onto a limit the gauge cannot see.** A target with no figures is moved to. Each
  moved thread then parks on the target with its own reset, staggered. Cost: one wasted turn start per
  thread. No loop, because a row on the default never qualifies.
- **PR 2, a moved thread stays moved.** After the old account resets, the moved threads stay on the new
  one. That is what a pin means, and the offer says "move". Moving back is "Switch account...".

## 8. Open questions from the review

1. **Can a PTY process outlive a daemon restart?** Answered: no, in practice. Dispatch runs PTY children
   through node-pty with no tmux or detach layer. The PTY master belongs to the daemon. When the daemon
   exits, the child gets a hang-up. A CLI that ignores it is cut off from Dispatch and sends nothing the
   daemon reads, so it can neither record a figure nor park. An empty map at boot is correct. Boot resume
   spawns a new process, which sets the map.
2. **A parked thread with no saved account wakes on today's default.** Answered: accepted under #236's
   known limit. The wake types into the running process when it is alive, so it is the same account. Only
   a respawn (after a restart) moves it to today's default. Its row then waits for the old account's reset
   at worst. F5 removes the cause.
3. **A token-added Claude account has no full read.** Answered: enough. After PR 1 nothing new is
   misfiled, the PR 1 cleanup forgets what was, and a stale window expires one hour past its reset
   (`snapshot.ts:152`).
4. **Should N43 A resume through the existing wake path?** Answered: yes. See section 2.8.
5. **Is the end-to-end step feasible?** Answered: not as written. See 5.3. The in-process wiring test is
   the gate. The `verify` daemon checks the summary shape and the migration on a copy of the data.

## 9. Owner decisions

Decided: N42 B (the chip follows the default account), N43 A (a switched paused thread resumes at
once), N44 B (the CLI login is named by its plan), N45 A (two PRs), N47 A (offer to move paused agents
to the new default).

Open:

- **UM-5. Which paused agents does the move offer include?** Since 4.27.1 every new thread saves the
  account it starts on, so nearly every paused agent is "pinned". Dispatch cannot tell a pin you chose
  from one it saved at start.
  - A. Every agent paused on another account of the tool, pinned or following the default, Chat and
    Control Planes included. The offer lists them by name. Recommended.
  - B. Only agents that follow the default. In practice: older threads, and Chat when it has no account
    set. Most paused agents stay where they are.
  - C. All except the pins you chose by hand. Dispatch starts marking a pin made by "Switch account..."
    or by the New Thread account pick. Pins made before PR 2 count as saved at start.
  - Default if not answered: PR 2 builds A. B or C changes one function and its tests.
