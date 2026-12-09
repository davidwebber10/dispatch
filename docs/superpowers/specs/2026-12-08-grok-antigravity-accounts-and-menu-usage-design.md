# Grok and Antigravity accounts, and usage in the account menu (design)

Date: 2026-12-08. Status: approved by the owner on 2026-12-08 ("all one release. looks good").
Target release: 4.22.0, in one release with the iPhone app design of the same date.

Base: `origin/main` at 4.21.0 (`cafee333`), branch `release/4.22.0`.

## 1. Intent

The owner runs more than one account for each harness and picks an account for a new thread by
how much of its limit is left: "I often switch accounts based on usage and hard to know on that
screen which account to use." Two things are missing:

- Only Claude Code and Codex have accounts. He asked for "grok / Gemini multi-account support".
- The Account menu of the New Thread window shows a name and an email, and no usage.

"Gemini" here is the Antigravity harness (`agy`), which runs the Gemini models. Dispatch has no
other Google harness.

## 2. Goals, non-goals, anti-goals

**Goals**

1. The Account menu shows a usage figure beside each account, for each harness that reports one.
2. A Grok thread can run on an added Grok account.
3. An Antigravity thread can run on an added Google account.
4. Usage figures for Antigravity accounts, and for Grok accounts if Grok gives a source.

**Non-goals**

- OpenCode accounts.
- An added Codex account in Pretty mode (the known limit of 3.21.0 stays).
- Chat on a Grok or Antigravity account (Chat runs on Claude or Codex).
- An automatic pick of the account with the most left.

**Anti-goals**

- A sign-in to a second account that signs the first account out, or that changes the login that
  the CLI itself uses on this Mac.
- A usage figure that is old with no sign that it is old.

## 3. What exists today (measured on 2026-12-08)

- Accounts: `auth/accounts.ts`, `<dataDir>/accounts.json`, `ACCOUNT_PROVIDERS = ['claude',
  'codex']`. `AccountsStore.spawnEnv(type, config)` gives the environment for a thread's account
  (`CLAUDE_CONFIG_DIR` or a token for Claude, `CODEX_HOME` for Codex). `cli` is always an
  account: the CLI's own login.
- About 30 places name the two providers one by one (core and web). The recon list is in
  section 8.
- Usage: `LimitSnapshots` keyed by `provider` or `provider@accountId`; windows `{usedPercent,
  resetsAt}`; `GET /api/usage-limits/summary` and the `usage-limits` event; the web store
  `useUsageLimits`. Sources exist for Claude and Codex only.
- The New Thread window (`components/sidebar/NewThreadModal.tsx`) loads accounts and not usage.
  The Account row is a `SearchSelect`. An option is `{value, label, hint?, disabled?}`: a label
  and one line under it. There is no place at the right of a row.
- Two places already show usage beside an account: `AccountSwitchModal` (a ring) and
  `ChatAccount` (the text "5-hour 41% used · weekly 59% used").

**Tests on this Mac (2026-12-08), with no sign-in done:**

| Test | Result |
| --- | --- |
| `GROK_HOME=<empty folder> grok models` | "You are not authenticated." The real login still worked after |
| `GROK_AUTH_PATH=<absent file> grok models` | "You are not authenticated." |
| `HOME=<empty folder> agy usage --json` | "Please sign in to view account usage." |
| `HOME=<folder with only `Library` linked> agy usage --json` | The first account's usage. The login came through the linked `Library` |
| `agy usage --json` | A weekly limit: `remaining_fraction` and `reset_time` for each model group (one group on this account) |
| `grok usage --json` | "can't show your plan's usage here yet. Run /usage inside grok instead." |

So a folder separates a Grok login, and Antigravity reports usage. The Antigravity login is one
fixed item in the macOS login keychain (service `gemini`, account `antigravity`), which a process
finds through `Library` in its home folder. It is not a file in `.gemini`. A home folder separates
an Antigravity login only when that folder does not lead to the owner's keychain. A second sign-in
was not made, so section 5.3 starts with a test.

## 4. Approaches

**Where a second login lives**

| Approach | For | Against |
| --- | --- | --- |
| A. One folder for each added account, and an environment variable that points the CLI at it (picked) | The same model as Codex and Claude folder accounts. The CLI's own login is not touched | Antigravity has no variable for its folder, so its account folder stands in for the home folder |
| B. Swap the login file before each start | No folder model | Two threads on two accounts cannot run at once. A crash leaves the wrong login |
| C. API keys as accounts (`GEMINI_API_KEY`, `XAI_API_KEY`) | Simple and safe | It is pay-as-you-go billing, not the owner's plans, and it reports no plan usage |

A is the pick. C is the fallback for Antigravity only, if the test of 5.3 fails.

**How the menu shows usage**

| Approach | For | Against |
| --- | --- | --- |
| A. Text at the right of each row (picked) | Reads at a glance, fits a phone, and the closed menu can show it too | `SearchSelect` gets one new field |
| B. Put it in the line under the name | No component change | It pushes out the email, and the eye must read each line |
| C. A ring, as in `AccountSwitchModal` | Looks like the Usage sheet | One ring shows one window; the owner needs the short and the weekly window together |

## 5. The design

### 5.1 The account model

- `ACCOUNT_PROVIDERS` becomes `['claude', 'codex', 'grok', 'agy']`. One table gives each
  provider its harness type, its title, its folder name and its environment. The one-by-one
  tests of section 8 read the table.
- `accounts.json` gets `grok: []` and `agy: []`, each row `{id, label, email?, dir, addedAt}`,
  as a Codex row.
- `cli` stays the CLI's own login for each provider, and gives an empty environment.
- The shared routes (`default`, rename, threads, delete) take the two new providers.
  `PATCH /api/terminals/:id/account` takes Grok and Antigravity threads.

### 5.2 A Grok account

- The folder is `<dataDir>/grok-accounts/<id>`. It holds the account's `auth.json`.
- A thread of the account starts with `GROK_AUTH_PATH=<folder>/auth.json`. Config, plugins,
  memory and sessions stay in the one Grok home, so a thread can change account and continue.
- If `grok login` or `grok agent stdio` does not obey `GROK_AUTH_PATH` (the builder tests both
  first), the folder becomes a whole `GROK_HOME`, with every entry of the real home linked in
  except the login files, as `providers/grok-home.ts` does for a thread today.
- Sign-in: "Add account…" makes the row, then opens the "Sign in" thread that Grok uses today,
  with the account's environment. "Sign in again" does the same for a row that exists.
- The email comes from the login file when it holds one.

### 5.3 An Antigravity account

- The folder is `<dataDir>/agy-accounts/<id>`. It stands in for the home folder: a thread of the
  account starts with `HOME=<folder>`.
- The links, made again at each start:
  - Each entry of the real home folder is linked, except `.gemini` and `Library`.
  - `Library` is a real folder. Each entry of the real `Library` is linked into it, except
    `Keychains`. So the account does not find the first account's keychain item.
  - `.gemini` is a real folder. Each entry of the real `.gemini` is linked into it (rules, MCP
    servers, conversations), except the files that hold or mark a login. The builder finds those
    files in the test below. So a thread keeps its rules and can continue after a change of
    account. If a conversation cannot continue under another account, the change drops the resume
    handle, as a Codex change does (`sessions/thread-settings-service.ts`).
- Sign-in uses the in-app flow that exists (`auth/agy-login.ts`, `agy acp --login`). It gets an
  account parameter and runs with the account's environment.
- **A test with a second Google account comes before any more work on this part.** The owner
  signs in to a second account in an account folder. The test passes when: `agy usage` with the
  real home still reports the first account; `agy usage` with the account folder reports the
  second; a thread on each account runs a turn at the same time; and all of this holds after the
  Mac restarts.
- **The known cost.** With `Keychains` not linked, a thread on an added Antigravity account
  cannot read the owner's keychain. A tool in that thread that keeps its login there (`gh`, git
  over HTTPS with the keychain helper) is signed out. SSH keys and files are not affected. The
  builder first looks for a way with no such cost (a login file that wins over the keychain
  item). If there is none, the accounts ship with the cost, and the account row and the release
  note say it.
- **If the logins cannot be kept apart at all**, Antigravity accounts ship as API-key accounts:
  a row holds the NAME of a secret, and a thread starts with `GEMINI_API_KEY` from it. The
  builder first tests that `agy` reads the variable. The menu then shows no usage for such a
  row. The release note says so.

### 5.4 Usage sources

- **Antigravity**: a poll runs `agy usage --json` with the account's environment, as
  `limits/codex-poll.ts` does for Codex. Each bucket becomes a window: `usedPercent = (1 -
  remaining_fraction) * 100`, `resetsAt = reset_time`. A `weekly` bucket maps to `seven_day`.
  When there is more than one model group, `seven_day` is the group with the most used (so the
  warning, the ring and the menu show the worst case), and the snapshot also keeps each group
  with its name for the Usage sheet.
- **Grok**: the builder tests `grok usage --json` with Grok's background service running, and
  the ACP session for a usage message. If one gives a plan limit, it feeds the same snapshot. If
  neither does, Grok rows show no figure, and the release note says so.
- The gauge loops the accounts of all four providers. `routes/usage-limits.ts` reports them.

### 5.5 The Account menu

- `SearchSelectOption` gets `meta?: string` and `metaTone?: 'normal' | 'warn' | 'danger'`. A row
  draws `meta` at the right, in the mono face, on the label's line. The closed menu draws the
  `meta` of the picked option before the arrow. The search does not match `meta`.
- The New Thread window reads `useUsageLimits` and builds `meta` for each account of the picked
  harness:
  - Claude and Codex: `5h 41% · wk 59%` (percent used, as the Usage sheet says it).
  - A provider with one window: `wk 3%`.
  - Codex Business credits: the balance, as the Usage sheet shows it.
  - An account that is not signed in: `sign in`.
  - No figure, or a figure whose window has reset since it was read: no text.
  - A figure older than 15 minutes: the text ends with its age, for example `· 2 h ago`.
- The tone follows the warning level of Settings > Usage limits: `warn` at that level, `danger`
  at 95% or more. It counts the windows that the usage ring counts: a model's own weekly window
  counts only when the New Thread window has that model picked (`usageGauge.ts`). When such a
  window sets the tone, the text names it, for example `5h 41% · wk 59% · Fable 96%`.
- When the window opens, it asks for a refresh of the picked harness's accounts
  (`POST /api/usage-limits/refresh`), at most one time in 60 seconds. The text changes in place
  when the `usage-limits` event arrives.
- The iPhone app shows the same short text in its Chat account menu. It makes the text itself
  from `GET /api/usage-limits/summary`; the daemon sends no ready text. That line belongs to the
  iPhone design, not to this work.
- `POST /api/usage-limits/refresh` gets an optional harness filter.

## 6. Calls I made (correct any of them)

1. "Gemini" means Antigravity.
2. The figures say percent used, not percent left, to match the Usage sheet.
3. The order of the accounts does not change with usage, and nothing is picked for the owner.
4. Grok can ship with accounts and with no usage figure, if Grok gives no source.
5. Antigravity falls back to API-key accounts if a second Google login cannot be kept apart.
6. An added Antigravity account can ship with the keychain cost of 5.3, if no way without it exists.
7. With more than one Antigravity model group, the menu shows the group with the most used.
8. An added Antigravity account shares the rules, MCP servers and conversations of the first.

## 7. Tests

- Core: the account store for four providers; `spawnEnv` for each kind; the routes; the
  Antigravity poll against recorded `agy usage --json` output; the link refresh of an account
  home folder; the Grok environment in PTY and Pretty starts.
- Web: `SearchSelect` with `meta` (row, closed menu, search does not match it); the New Thread
  window for each harness: figures, `sign in`, no figure, an old figure, the tone, the refresh.
- By hand, with the owner (each needs a real second account): the test of 5.3; a Grok thread on
  an added account, with the first login unchanged; a switch of account on a running thread.

## 8. Places that name the providers today

Core, under `packages/core/src/`: `auth/accounts.ts` (`ACCOUNT_PROVIDERS`, `AccountsView`,
`FileShape`, `CLI_LABEL`, `accountProviderOf`, `load`, `view`, `has`, `rename`, `remove`,
`spawnEnv`); `routes/accounts.ts` (`isProvider`, the `GET /` body, the login routes);
`server-routes.ts` (`typeOf`); `daemon/build.ts` (the provider loop, `accountEnv`,
`providerOfType`, `accountDirectory`); `daemon/wire-limits.ts` (`limitAccount`, `accountRefs`);
`sessions/thread-spawner.ts` (the structured `accountId`); `sessions/thread-settings-service.ts`
(`switchAccount`); `limits/gauge.ts` (`PROVIDERS`, `PROVIDER_NAME`); `limits/account.ts`
(`accountIdFor`); `routes/usage-limits.ts` (`REPORTING`); `endless/signed-out.ts`;
`auth/auth-failure.ts`; `structured/agy-manager.ts`; `assist/run.ts`.

Web, under `packages/web/src/`: `api/types.ts` (`AccountProvider`, `AccountsView`);
`api/client.ts` (`getAccounts`); `lib/hostCopy.ts` (`accountDisplayLabel`); `stores/accounts.ts`
(`accountProviderOf`); `components/sidebar/NewThreadModal.tsx` (`accountProvider`);
`components/settings/AccountsSection.tsx`; `components/common/AccountSwitchModal.tsx`;
`components/mobile/AllThreadsView.tsx`; `components/layout/usageGauge.ts`;
`components/layout/UsageRings.tsx`; `components/tabs/chat/signInFlow.tsx`;
`packages/sdk/index.d.ts` and `plugins/facade.ts` (`harness`).

The line numbers were read on 4.20.1. The builder reads them again on the branch.

## 9. Left to the builder

- The exact shape of the provider table, and the order of the work.
- The look of `meta` within the type scale and the colours that the Usage sheet uses.
- Which entries of a Grok home are linked, if 5.2 falls back to a whole `GROK_HOME`.
