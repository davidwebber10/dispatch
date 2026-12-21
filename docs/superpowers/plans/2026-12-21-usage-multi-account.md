# Usage gauge with two Claude accounts: fix plan

Date: 2026-12-21. Base: origin/main 06046b43 (live daemon 4.27.2).
Status: plan only. No code changed. No change to the live daemon.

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

   No saved account, so `acc` = the **current** default = `5c1f2b6d`. The Team window was recorded under
   `claude-code@5c1f2b6d`. Its `figureAt.five_hour` is 1797878608908 = 18:43:28.9, the same instant.
7. Every later read of the personal account (`get_usage`, about every 2 minutes) reported `seven_day`
   only. That read merges (`replace = false`, `limits/claude-get-usage.ts:92`), and
   `windowsFromGetUsage` (`claude-get-usage.ts:32-43`) silently skips a `null` window. So the wrong
   `five_hour` is never removed. It stays until one hour past its reset (`limits/snapshot.ts:152`), that
   is 21:10 UTC.
8. The gauge raised a push for it. `usage_limit_alerts` holds `claude-code|acct:5c1f2b6d|five_hour|1797883800000`
   next to the Team key. The owner may have had a "Claude (Personal Ultra) usage at 100%" push.

The two entries have the same `resetsAt` to the millisecond because they are the same Team window.

### 1.3 The defects, by file

| # | Defect | Where |
|---|---|---|
| D1 | A stream figure is filed by the thread's saved account or the **current** default, not by the account the process was spawned on. | `daemon/wire-limits.ts:106-112` |
| D2 | A usage-limit stop is parked with no account. The park table has no account column. | `limits/service.ts:108-120`, `db/usage-limits.ts:31`, `db/schema.ts:207` |
| D3 | The paused banner groups by provider only. All Claude accounts share one pause. | `limits/gauge.ts:274-300` (`pausedGroups`) |
| D4 | The "has the limit cleared" check reads the CLI login's figures for every row. | `limits/gauge.ts:256-257` (`freshClearEnd` calls `providerSummary(r.provider)`, default `cli`) |
| D5 | `nearLimit` and `activePauses` (the future spawn guard, ledger N8) read the CLI login only. | `limits/gauge.ts:315-331` |
| D6 | The `get_usage` read merges, and drops `null` windows, so a window the account does not have is never removed. It also skips `limits[]`, so the Fable weekly window is missing for a folder account. | `limits/claude-get-usage.ts:32-43`, `:92` |
| D7 | A folder account never gets a plan name. `get_usage` passes `plan = undefined`. Only the token reader reads the profile. | `limits/claude-get-usage.ts:92`, `limits/claude-usage.ts:321-329` |
| D8 | A folder account's identity is `acct:<id>`, not its login. A re-login of that folder into another organization is not noticed. | `daemon/wire-limits.ts:91-99` |
| D9 | Switching a parked thread to another account leaves its park row. It stays "paused" on the old account's limit. | `sessions/thread-settings-service.ts:235-275` (`switchAccount`) |
| D10 | The web treats a pause as per provider. Every Claude entry turns red in the sheet and the chip. | `web/src/components/layout/usageGauge.ts:41-43` (`activePaused`), `:75`, `:136`, `:251`, `:288`, `:346` |
| D11 | The banner and its dismiss key are per provider. | `web/src/components/layout/UsageBanner.tsx:21`, `stores/dismissedNotices` |

Not a cause here, but found on the way:

- `account` is shown as `null` in the coordinator's evidence. The summary has no `account` field. It
  sends `accountId` (`cli`, `5c1f2b6d`) and `label`. The internal identity is stripped on purpose
  (`gauge.ts:306`). The per-account keying of snapshots works. The attribution in front of it does not.
- A removed account's snapshot lingers: `claude-code@d701965d` (account `token:16c0ff…`, last figure
  2026-12-10) is still in `usage_limit_snapshots`. It is not shown, because that account is not listed.

### 1.4 Codex "credits 100%" is real

`codex app-server` `account/rateLimits/read` for the CLI login answers `planType: business`,
`individualLimit: { limit: 5000, used: 5000.0, remainingPercent: 0, resetsAt: 1798761600 }`, which is
2027-01-01 00:00 UTC. The 100% is correct.

One small bug: the answer has `credits: { hasCredits: true, balance: null }`, and `codex-poll.ts:124`
turns `Number(null)` into `0`. The sheet shows "0 credits" when Codex gave no balance. Fix it in the same
change (step 9).

## 2. Fix design

### 2.1 One rule

Every figure, every stop and every pause belongs to the account **the process ran on**. That is the
account the spawn env was built for. It is never the thread's config read later, and never the current
default.

### 2.2 The running account (core, harness-neutral)

The spawner already resolves this account once per spawn: `sessions/thread-spawner.ts:890-891`
(`config.accountId`, else `accountDirectory.defaultId(type)`, else `cli`; `cli` for a harness with a shared
Pretty process). Each structured manager stores it on its session (`structured/manager.ts:161, 635`,
`codex-manager.ts:225`, `acp-manager.ts:113`). Chat already does the right thing with
`endless.accountOfProcess` (`endless/service.ts:604-611`).

1. Pull the resolution at `thread-spawner.ts:890-891` into one function, `spawnAccountFor(terminal, config)`,
   used by the structured spawn **and** the PTY spawn. The PTY spawn must use the same answer for its env
   (`accounts.spawnEnv` / `threadEnv`).
2. Add `sessions/running-account.ts`: a small in-memory registry, `terminalId -> { accountId, since }`.
   The spawner sets it when a process starts (both transports). It is cleared on process exit. One
   process per thread, so the newest start wins.
3. Carry the account on the manager events. In `structured/shared/events.ts:72` the `'rate-limit'` and
   `'usage-limit'` events get a third argument, `accountId?: string`, from `session.accountId`. Every
   manager has that field, so no harness test is needed. A manager that cannot tell leaves it undefined.
4. `wire-limits.ts` files a `rate-limit` by, in order: the event's account; the running-account registry;
   Chat's `accountOfProcess`. If none answers, **drop the figure** and log once. Never fall back to the
   current default. A dropped figure costs nothing: the gauge's own read refills the account within minutes.
5. The PTY banner path (`daemon/wire-pty.ts:182-185`) and the structured path
   (`sessions/harness-registry.ts:73-74`) pass the account to `park` from the registry or the event.

### 2.3 Parks per account

1. Migration: `ALTER TABLE usage_limit_parks ADD COLUMN account_id TEXT` (same pattern as
   `db/schema.ts:458-466`).
2. `UsageLimitService.park(terminalId, provider, limit, accountId)` stores it (`limits/service.ts:108`).
   `ParkRow` gets `account_id: string | null`.
3. The stagger between wakes (`service.ts:157-159`) keys on `provider|account`. Two accounts' threads do
   not wait on each other.
4. `gauge.ts` `pausedGroups` groups by `provider|account_id`. `PausedGroup` gets `accountId` and `label`
   (from `accountRefs()`).
5. `rowEnd` / `freshClearEnd` read the row's own account: `providerSummary(r.provider, r.account_id ?? 'cli')`.
6. `nearLimit(provider, accountId)` and `activePauses(provider, accountId?)` take the account. Callers that
   mean "the account a new thread would use" pass the default.
7. Switching a parked thread's account (D9) ends the pause on the old account. See owner decision UM-2 for
   what happens next.

### 2.4 Windows only when the account reports them

1. `get_usage` answers with the same body as `/api/oauth/usage` (it has `five_hour`, `seven_day`,
   `limits[]`, `extra_usage`). Parse it with `parseClaudeUsage` (`claude-usage.ts:68`) instead of
   `windowsFromGetUsage`. Folder accounts then get the Fable weekly window and the spend line too.
2. Record a `get_usage` read with `replace = true`, as the token reader does (`claude-usage.ts:329`). A
   full read lists every window the account has, so a window it omits or nulls is gone. That alone
   removes the wrong `five_hour` from the personal snapshot on the first read after deploy.
3. The stream path keeps merging. A `rate_limit_event` may carry one window only. After 2.2 it can only
   merge into the right account.
4. The probe path (`claude-probe.ts:67`, a tiny turn) also keeps merging. It reads the stream.
5. No harness rule is added. "This account has no 5-hour window" is a fact of the data. The web already
   draws only the windows a provider entry has.

### 2.5 Plan names

Order for a Claude account's `plan`:

1. The token reader's profile, as today (`planOfProfile`, `claude-usage.ts:161`).
2. For a folder account (no token): `oauthAccount.planDisplayName` from the folder's `.claude.json`, read
   with the cached reader in `limits/account.ts` (`readId` already caches by mtime and size). Fallback:
   `organizationType` through the same `ORG_PLANS` map.
3. Last: `get_usage`'s `subscription_type`, title-cased (`max` -> `Max`, `team` -> `Team`).

`get_usage` passes that plan to `record`. The account list's own `plan` (`accounts.json`, now the stale
`Max_20x`) is refreshed from the same answer when it differs, through `AccountsStore.updateClaude`.

### 2.6 A folder account's identity (D8)

`limitAccount('claude-code', id)` for an account with a `configDir` becomes
`claudeAccountId({ CLAUDE_CONFIG_DIR: dir })` (person uuid plus organization uuid, as for `cli`), with
`acct:<id>` only when that file cannot be read. A re-login into another organization then starts a fresh
snapshot, as it already does for the CLI login. The migration (section 4) rewrites stored identities so
history is not lost.

## 3. UI with two Claude accounts

Everything below reads the summary's entries by `provider` + `accountId` and their flags. No view tests a
harness type.

### 3.1 Labels

- An entry is named `entryName` (`usageGauge.ts:108`): the tool, plus the account label when the tool has
  more than one entry. Today: "Claude · CLI login (this computer)" and "Claude · Personal Ultra".
- The plan shows beside it: "Team", "Ultra".
- The CLI login label is unhelpful next to a named account. See owner decision UM-3.

### 3.2 Windows

- The personal card shows Weekly and Fable weekly. No 5-hour row, because the account reports none.
- The rail chip's text lines (`chipModel`, `usageGauge.ts:83`) leave out "Session (5h)" when the picked
  entry has no `five_hour` window, instead of showing `–`. `–` stays for a window that exists but has no
  current figure.
- `accountUsageMeta.ts:48-50` already skips a missing window.

### 3.3 Which entry drives the chip

Today the chip takes the worst entry over every account (`chipModel` score, `usageGauge.ts:75`), and the
overall tone is red if any ring is paused (`chipTone`, `usageGauge.ts:366-370`). With the Team login
paused, that stays red even when every new thread goes to the personal account. Owner decision UM-1.

Whatever UM-1 picks, these hold:

- `activePaused` returns `provider|accountId` keys. A pause reddens only its own account's ring, row and card.
- `chipRings` drops its "CLI login only" special case (`usageGauge.ts:345-346`).
- A paused account with no figures still gets a ring (today's fallback at `usageGauge.ts:357-361`), keyed
  by its account.

### 3.4 The paused banner

- One line per paused account. With one account of a tool, the text is unchanged ("Claude agents paused:
  session limit, resumes 8:10 PM (2 threads)").
- With more than one, the line names the account: "Claude · CLI login agents paused: session limit,
  resumes 8:10 PM (2 threads)".
- Click opens that account's first paused thread.
- The × hides that account's line only. The dismiss key becomes `provider|accountId`. An old key
  (`provider`) reads as `provider|cli`.

### 3.5 Pushes

Already per account (`gauge.ts:390-400`, tag `usage-<provider>-<accountId>-<type>`). With 2.2 in place a
push can only name the account that crossed.

### 3.6 Pre-existing harness tests in views

`UsageRings.tsx:287` and `:298-300` test `provider === 'claude-code'` for the sign-in access card. This
breaks the AGENTS.md rule. This change touches that file, so move it to a flag: the account view already
carries `usageAccess` (`auth/accounts.ts:56`). Show the card from that flag alone.

## 4. Migration

One boot step, guarded by an app_state flag `usage_limit_multi_account_v1`, in `wire-limits.ts` after the
accounts load:

1. **Parks.** Add `account_id`. Backfill each row: the running account of its thread if a process is
   alive, else the thread's saved `accountId`, else `cli`. This guess can be wrong for a thread whose
   account was switched after it parked (today: `c772079f`). Rows live a few hours at most. Both of
   today's rows end at 20:10 UTC. Accept it and say so in the release note.
2. **Snapshots.** For each added Claude account with a `configDir`, rewrite the stored `account` from
   `acct:<id>` to the new identity (2.6), in `usage_limit_snapshots` and `usage_limit_history`. Then drop
   `five_hour` from every added-account Claude snapshot and its history. The next full read (2.4) puts it
   back where it is real. A wrong figure is worse than a missing one for two minutes.
3. **Orphans.** Delete snapshot and history keys of accounts that are no longer listed (today
   `claude-code@d701965d`). Only when the accounts list loaded whole (`AccountsStore.listed`).
4. **Alert keys.** Rewrite the identity part of `usage_limit_alerts` keys the same way as step 2. Drop
   `five_hour` keys of added Claude accounts. Keys expire at their reset anyway (`gauge.ts:358`).
5. **Web.** Dismissed-banner keys `provider` are read as `provider|cli`. No stored rewrite.

Downgrade: an older daemon ignores the new column and the rewritten identity. It would show the added
account's figures as missing until its next read. No data loss.

## 5. Tests

Run the touched files, then the full suite once. Output to a file, then read the file.

Core:

- `limits/snapshot.test.ts`: a `replace` read with `five_hour: null` removes a stored `five_hour`.
- `limits/claude-get-usage.test.ts`: the real `get_usage` bodies from 2026-12-21 (Ultra: `five_hour`
  null, `limits[]` weekly and Fable; Team: session 100%) as fixtures. Ultra records `seven_day` and
  `seven_day_fable`, no `five_hour`, plan "Ultra". The read replaces.
- New `daemon/wire-limits.test.ts` (or extend `tests/endless/chat-account.test.ts`): the regression of
  1.2. A thread with no saved account spawns on `cli`. The default changes to an added account. A
  `rate_limit_event` from the old process is filed under `cli`. With no account known, the figure is dropped,
  never filed under the default.
- `limits/service.test.ts`: `park` stores the account. The stagger is per account.
- `limits/gauge.test.ts`: two accounts, one paused. `pausedGroups` gives one group per account.
  `freshClearEnd` reads the row's account. A clear figure on account B does not end account A's pause.
  `nearLimit` and `activePauses` per account.
- `db/usage-limits-migration.test.ts`: the column add, the backfill, and the boot migration steps 2 to 4,
  run twice (idempotent).
- `sessions/thread-settings-service` tests: switching a parked thread's account ends its pause (and,
  per UM-2, resumes it or not).
- `limits/codex-poll.test.ts`: `hasCredits: true, balance: null` gives no balance, not 0.
- `tests/routes/usage-limits-keys.test.ts`: the summary's `paused[]` carries `accountId` and `label`.

Web:

- `layout/usageGauge.test.ts`: `activePaused` per account; `chipRings` reddens only the paused account;
  `ringModels` and `usageTables` paused per entry; the chip pick per UM-1; no 5h line for an entry
  without `five_hour`.
- `layout/UsageBanner.test.tsx`: two lines for two paused accounts; per-account dismiss; an old
  provider-only dismiss key still hides the CLI login line.
- `layout/UsageRings.test.tsx`: the access card shows from the flag, for any harness.

End to end: the `verify` skill, an isolated daemon with two fake Claude accounts, a scripted
`rate_limit_event` from each, a default change between them, and a park on one.

## 6. Order of work

1. `spawnAccountFor` and the running-account registry. Both transports use it. (2.2 steps 1-2)
2. Account on the manager events, and the attribution in `wire-limits.ts`. Regression test first. (2.2 steps 3-4)
3. Park account: column, service, wiring, stagger. (2.2 step 5, 2.3 steps 1-3)
4. Gauge per account: groups, clear check, spawn-guard helpers. (2.3 steps 4-6)
5. `get_usage` parse and replace. Plan names. Folder identity. (2.4, 2.5, 2.6)
6. Account switch ends the pause, per UM-2. (2.3 step 7)
7. Boot migration. (4)
8. Web: per-account pause, chip per UM-1, banner, labels per UM-3, the access-card flag. (3)
9. Codex null balance. (1.4)
10. Release note.

Process (ledger N14): this is a non-trivial code PR in the dispatch repo. It gets two independent
reviewers who are not the build thread, a Fable code-reviewer and a GPT 6 Astra reviewer on the Codex
harness, then a fix pass on their findings, before merge.

## 7. Risks

- Dropping a figure with no known account (2.2 step 4) can leave an account with no stream figures for a
  thread type that never says its account. Every manager has `session.accountId`, and the gauge's reads
  cover each account on their own. Low risk.
- `get_usage` is marked Experimental in the CLI schema. With `replace = true`, a malformed answer must not
  wipe windows. Keep the "no windows parsed -> record nothing" guard (`claude-get-usage.ts:91`).
- Older threads still move with the default (#236's known limit). This plan fixes what the gauge shows.
  It does not pin those threads. Saving the account of an older thread at its next start is a separate
  question, out of scope.

## Owner decisions

UM-1, UM-2, UM-3. Full text in the block at the end of the planner's report and below.

- **UM-1. Which account drives the chip.** A: the worst account of each tool, as today, now per account.
  B: the account new threads use (the tool's default). Another account's pause shows on its own red ring
  and in the banner. Recommended: B.
- **UM-2. A parked thread switched to another account.** A: end the pause and send the resume message on
  the new account at once. B: end the pause and wait for the owner. Recommended: A.
- **UM-3. The CLI login's name in the usage display.** A: keep "CLI login (this computer)". B: show the
  plan in its place ("Claude · Team") until the owner renames it. Recommended: B.
