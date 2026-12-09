# Grok and Antigravity Accounts, and Usage in the Account Menu Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The Account menu of the New Thread window shows a usage figure for each account, and a Grok or Antigravity thread can run on an added account.

**Architecture:** One provider table (`packages/core/src/providers/account-providers.ts`, no runtime imports, read by core and web) replaces the one-by-one `claude`/`codex` tests. An added account is a folder under the data dir, and one environment variable points the CLI at it (`GROK_AUTH_PATH` for Grok, `HOME` for Antigravity). Usage comes from the existing snapshot store and `usage-limits` summary; the web makes the short text itself, and `SearchSelect` gets one new field to show it.

**Tech Stack:** TypeScript, Node 22 (ESM), Express, better-sqlite3, vitest, supertest; React, zustand, @testing-library/react, Phosphor icons.

**Spec:** `docs/superpowers/specs/2026-12-08-grok-antigravity-accounts-and-menu-usage-design.md`

## Global Constraints

- Core imports need explicit `.js` extensions (ESM); the build and tests pass without them but the daemon will not start.
- Run core tests from inside a Dispatch thread with `env -u DISPATCH_API -u DISPATCH_AUTH` in front, or about 93 MCP tests fail for an unrelated reason.
- Test runs: run the affected test files while you work, then the full suite once at the end. Do not pipe a test run through `head` or `tail`; write the output to a file, then read the file. Never kill a process that you did not start.
- Never build in the main checkout `/Users/davidwebber/Sites/dispatch` (the live daemon serves from it). All work happens in the worktree `/Users/davidwebber/Sites/dispatch-worktrees/release-4.22.0` (branch `release/4.22.0`).
- Never start a second daemon against the real `~/.dispatch`. To run a daemon for a check, use a fake HOME and its own port.
- Git: commit after each task. Never use `git stash`, `git reset --hard`, `git checkout -- .` or `git clean`. Never push. Never tag. Never run `dispatch release`.
- UI: no emoji as icons; controls use Phosphor icons. Fixed-width icon buttons need `padding: 0`.
- Never print, log or commit a token, a key or the contents of a login file. To compare a login file, compare its hash (`shasum -a 256`). To learn its shape, print key names only.
- The four `package.json` versions are not changed by this plan.
- Do not run `grok` or `agy` in an automatic step: they are signed in to real accounts. Only the owner steps (Tasks 8, 11, 15, 17, and the by-hand steps of 10, 14) run them, with the owner present.
- Wire names. A usage snapshot and a summary entry use the terminal type as `provider`: `claude-code`, `codex`, `grok`, `antigravity`. An account list uses the account provider: `claude`, `codex`, `grok`, `agy`. The table of Task 5 converts.
- Figures say percent used, never percent left. The order of accounts does not change with usage, and nothing is picked for the owner (spec section 6, calls 2 and 3).
- Exact values from the spec: a figure is old after 15 minutes; `danger` is 95% or more; `warn` is `warnPercent` of Settings; the web asks for a refresh of one harness at most one time in 60 seconds; `usedPercent = (1 - remaining_fraction) * 100`; a `weekly` bucket is the `seven_day` window.

**Before Task 1.** The worktree has no `node_modules`: run `pnpm install` in the worktree root one time. Make a log folder outside the repo: `mkdir -p /tmp/d422`.

**Test commands** (from the worktree root; `<files>` are paths relative to the package):

- Core: `(cd packages/core && env -u DISPATCH_API -u DISPATCH_AUTH pnpm exec vitest run <files>) > /tmp/d422/core.log 2>&1; echo $?`, then read the log.
- Web: `(cd packages/web && pnpm exec vitest run <files>) > /tmp/d422/web.log 2>&1; echo $?`, then read the log.

"Run core: X. Expected: FAIL (reason)" uses these commands. "PASS" means exit 0 and no failed test in the log. In each test list below, a line is one test: its name, then its assertions.

## Build order for the night of 2026-12-08 (the owner is not present)

The owner asked for the build to run through the night. Tasks 8, 11, 15 and 17, and the by-hand steps of Tasks 10 and 14, need the owner, so they wait for the morning. The code is built now on two assumed outcomes, and each assumption is one value that the owner test can change:

- **Grok: outcome A is assumed** (`GROK_AUTH_PATH`). The measured fact supports it: an absent file at the path gives "You are not authenticated." No email key is known, so `parseGrokAuth` and `grokIdentity` are not written.
- **Antigravity: outcome K is assumed** (`AGY_LINK_KEYCHAINS = false`), with no known login file: the account's `.gemini` is a real, empty folder with no links (spec 5.3). The list of login files is one exported constant, empty now.
- Task 15 (API-key accounts) is not built unless the owner test gives outcome API.
- **The owner's decision, 2026-12-08:** "i don't have another account, i just want the functionality there. we can test later". So Tasks 8 and 11 and the by-hand steps of Tasks 10 and 14 do not block the release. The docs and the release note say that Grok and Antigravity accounts are built but not yet tested with a second login, and they give the test steps of Tasks 8 and 11 for a person who has two accounts.

## Review Focus

1. **The real home folder changes between two starts of an Antigravity account** (a new dotfile, a deleted folder, a file that `agy` wrote into the account folder). Expected: the new entry is linked, the dead link is removed, and a real file in the account folder is never replaced. Test in Task 12.
2. **The owner removes an Antigravity account.** Its folder is full of links into the real home folder. Expected: only the links and the account's own files go; no file of the real home folder is deleted. Test in Task 13.
3. **`agy usage --json` prints something else**: the signed-out sentence, a `status` that is not `SUCCESS`, no groups, a bucket with no fraction, a fraction above 1, a `reset_time` that is not a date. Expected: no snapshot is written, the earlier figure stays, and the menu never shows `NaN%`. Test in Task 16.
4. **The browser clock is behind the daemon clock, or an older daemon sends no `accountId`.** Expected: the text never shows a negative age, and an entry with no `accountId` is the CLI login. Test in Task 2.
5. **The owner starts the sign-in of a second Antigravity account while the first still waits for its code.** Expected: the first attempt ends, and its code never reaches the second process. Test in Task 13.

---

# Part 1: Usage in the Account menu (Claude and Codex)

Part 1 changes no account model and can ship alone.

### Task 1: `SearchSelect` shows `meta`

**Files:**
- Modify: `packages/web/src/components/common/SearchSelect.tsx:5-12` (option type), `:185-188` (trigger), `:218` (label line of a row)
- Test: `packages/web/src/components/common/SearchSelect.test.tsx`

**Interfaces:**
- Produces: `SearchSelectOption` gains `meta?: string` and `metaTone?: 'normal' | 'warn' | 'danger'`. A row draws `<span data-testid="option-meta">`; the closed trigger draws `<span data-testid="trigger-meta">` before the arrow. Exported `META_COLOR = { normal: 'var(--color-text-secondary)', warn: 'var(--color-status-yellow)', danger: 'var(--color-status-red)' }`.

- [ ] **Step 1: Write the failing tests.** Options: `[{ value: 'cli', label: 'CLI login', hint: 'this computer' }, { value: 'w', label: 'Work', hint: 'w@example.com', meta: '5h 41% · wk 59%', metaTone: 'warn' }]`, `ariaLabel="Account"`.
  - `a row shows its meta in the colour of its tone`: open; `within(getByRole('option', { name: /Work/ })).getByTestId('option-meta')` has the text `5h 41% · wk 59%` and `style.color === 'var(--color-status-yellow)'`; the `CLI login` row has no `option-meta`.
  - `the closed menu shows the meta of the picked option`: with `value="w"`, `within(combobox).getByTestId('trigger-meta')` has the text; with `value="cli"`, `queryByTestId('trigger-meta')` is null.
  - `the search does not match meta`: open, type `59%` into `getByRole('textbox', { name: 'Search account' })`; `queryAllByRole('option')` has length 0 and `No matches` shows.
- [ ] **Step 2: Run web: `src/components/common/SearchSelect.test.tsx`. Expected: FAIL (no `option-meta`).**
- [ ] **Step 3: Implement.** The filter stays as it is (label, value, hint). The meta uses the font of `hint` (`400 fontVar(lg ? 11 : 10.5) var(--font-mono)`) and `META_COLOR[o.metaTone ?? 'normal']`.
  - Row: the label line becomes a flex row with `flexWrap: 'wrap'`, `columnGap: 8`. The label keeps its ellipsis with `flex: '1 1 8ch'`, `minWidth: 0`. The meta has `flex: '0 0 auto'`, `marginLeft: 'auto'`, `whiteSpace: 'nowrap'`. On a narrow phone the meta moves under the label; it is never cut, because a cut hides the age of an old figure.
  - Trigger: the meta sits between the label span and the arrow, with `flexShrink: 0`, `marginLeft: 8`, `whiteSpace: 'nowrap'`. The label span truncates first.
- [ ] **Step 4: Run web: the same file. Expected: PASS.**
- [ ] **Step 5: Commit.** `git add packages/web/src/components/common/SearchSelect.tsx packages/web/src/components/common/SearchSelect.test.tsx && git commit -m "feat(web): SearchSelect options take a meta text with a tone"`

### Task 2: The usage text of one account (`accountUsageMeta`)

**Files:**
- Create: `packages/web/src/components/sidebar/accountUsageMeta.ts`
- Test: `packages/web/src/components/sidebar/accountUsageMeta.test.ts`

**Interfaces:**
- Consumes: `liveValue`, `peakWindow`, `ringTypes`, `creditBalanceLabel` (`components/layout/usageGauge.ts:19,26,314,217`); `TYPE_LABEL` (`components/inspector/usageLimits.ts:28`); `UsageSummary`, `UsageSummaryProvider` (`api/types.ts:668,699`).
- Produces:

```ts
export interface AccountUsageMeta { text: string; tone: 'normal' | 'warn' | 'danger' }
export const META_STALE_MS = 15 * 60_000;
export const META_DANGER_PERCENT = 95;
/** '16 min ago' below 60 minutes, '2 h ago' below 48 hours, then '3 d ago'. Rounded. */
export function ageLabel(ms: number): string;
export function accountUsageMeta(i: {
  summary: UsageSummary | null;
  type: string;          // the terminal type: 'claude-code' | 'codex' | 'grok' | 'antigravity'
  accountId: string;
  signedOut: boolean;
  model: string | null;  // the model picked in the window, or null for Default
  now: number;
}): AccountUsageMeta | null;
```

- [ ] **Step 1: Write the failing tests.** Fixtures:

```ts
const NOW = 1_800_000_000_000, H = 3_600_000;
const entry = (over: Partial<UsageSummaryProvider> = {}): UsageSummaryProvider => ({ provider: 'claude-code', accountId: 'cli', asOf: NOW - 60_000,
  windows: { five_hour: { usedPercent: 41, resetsAt: NOW + H }, seven_day: { usedPercent: 59, resetsAt: NOW + 24 * H } }, ...over });
const sum = (...providers: UsageSummaryProvider[]): UsageSummary => ({ warnPercent: 80, providers, paused: [] });
const meta = (s: UsageSummary | null, over = {}) => accountUsageMeta({ summary: s, type: 'claude-code', accountId: 'cli', signedOut: false, model: null, now: NOW, ...over });
```

  | Test | Input | Expected |
  | --- | --- | --- |
  | two windows | `meta(sum(entry()))` | `{ text: '5h 41% · wk 59%', tone: 'normal' }` |
  | one window | provider and type `antigravity`, windows `{ seven_day: 3% }` | text `wk 3%` |
  | Codex Business balance | type `codex`, windows `{ credits: 12% }`, `creditBalance: { balance: 83273, unlimited: false }` | text `83,273 credits` |
  | credits with no balance | the same with no `creditBalance` | text `credits 12%` |
  | not signed in | `signedOut: true`, with figures | `{ text: 'sign in', tone: 'normal' }` |
  | nothing to show | `summary: null`; `accountId: 'acc-2'` with no entry; only a window with `resetsAt: NOW - 1` | `null` for each |
  | a window past its reset | `five_hour` past its reset, `seven_day` live | text `wk 59%` |
  | age | `asOf` = `NOW` minus 15 min, 16 min, 2 h, 72 h | no suffix; `· 16 min ago`; `· 2 h ago`; `· 3 d ago` |
  | tone | one `five_hour` window at 79, 80, 94, 95 | `normal`, `warn`, `warn`, `danger` |
  | a model's window | a `seven_day_fable` window at 96 added | `model: 'fable'` gives `{ text: '5h 41% · wk 59% · Fable 96%', tone: 'danger' }`; `model: 'opus'` gives `{ text: '5h 41% · wk 59%', tone: 'normal' }` |
  | Review Focus 4: clock | `asOf: NOW + 20 * 60_000` | text `5h 41% · wk 59%` (no age) |
  | Review Focus 4: older daemon | the entry has no `accountId` key | text `5h 41% · wk 59%` |

- [ ] **Step 2: Run web: `src/components/sidebar/accountUsageMeta.test.ts`. Expected: FAIL (module not found).**
- [ ] **Step 3: Implement.** The rules, in this order:
  1. `signedOut` gives `{ text: 'sign in', tone: 'normal' }`.
  2. The entry is the one with `provider === type` and `(accountId ?? 'cli') === i.accountId`. None gives `null`.
  3. Parts: `5h N%` from `liveValue(windows.five_hour, now)`, then `wk N%` from `liveValue(windows.seven_day, now)`. A `null` value gives no part. `N` is rounded.
  4. With no part from rule 3: `creditBalanceLabel(entry.creditBalance)` when it gives text, else `credits N%` from `liveValue(windows.credits, now)`. Still nothing gives `null`.
  5. The peak is `peakWindow(entry, now, ringTypes(model)) ?? peakWindow(entry, now, ['credits'])`. The tone is `danger` at `>= META_DANGER_PERCENT`, else `warn` at `>= summary.warnPercent`, else `normal`.
  6. When the tone is not `normal` and the peak's type is not `five_hour`, `seven_day` or `credits`, add the part `<TYPE_LABEL[type] ?? type> N%`.
  7. When `now - entry.asOf > META_STALE_MS`, add the part `ageLabel(now - entry.asOf)`.
  8. Join the parts with ` · `.
- [ ] **Step 4: Run web: the same file. Expected: PASS.**
- [ ] **Step 5: Commit.** `git add packages/web/src/components/sidebar/accountUsageMeta.ts packages/web/src/components/sidebar/accountUsageMeta.test.ts && git commit -m "feat(web): the short usage text of one account"`

### Task 3: The refresh filter (`harness`)

**Files:**
- Modify: `packages/core/src/limits/gauge.ts:548-571` (`refreshNow`), `packages/core/src/routes/usage-limits.ts:44-55`, `packages/core/src/daemon/wire-limits.ts:186`, `packages/core/src/server-routes.ts:158` (the `refresh` type)
- Modify: `packages/web/src/api/client.ts:288`, `packages/web/src/stores/usageLimits.ts`
- Test: `packages/core/src/limits/gauge.test.ts`, `packages/core/src/routes/usage-limits.test.ts`, `packages/web/src/stores/usageLimits.test.ts`

**Interfaces:**
- Produces (core): `UsageGauge.refreshNow(only?: string): Promise<void>`; `only` is a terminal type. The route option is `refresh?: (harness?: string) => Promise<void>`. `POST /api/usage-limits/refresh` takes the JSON body `{ harness?: string }`; a value that fails `isAgentType` (`providers/agent-types.js`) answers `400 { error: 'unknown harness' }` and reads nothing.
- Produces (web): `api.refreshUsage(harness?: string)`; the store gains `refreshedAt: Record<string, number>` and `refreshFor(harness: string): Promise<void>`; exported `REFRESH_FOR_MIN_MS = 60_000`.

- [ ] **Step 1: Write the failing core tests.**
  - `gauge.test.ts`, `refreshNow with a harness reads only the accounts of that harness`: build the gauge as the test at line 1196 does, with accounts `claude-code`/`cli` and `codex`/`cli`, a `readClaudeUsage` spy and a `pollCodex` spy; after `await g.refreshNow('codex')`, the Claude spy has no call and `pollCodex` was called with `'cli'`.
  - `usage-limits.test.ts` (uses `withRefresh`, line 150), `passes the harness of the body`: `.send({ harness: 'codex' })` gives 200 and `refresh` was called with `'codex'`. `refuses a harness it does not know`: `.send({ harness: 'nope' })` gives 400 and `refresh` has no call.
- [ ] **Step 2: Run core: `src/limits/gauge.test.ts src/routes/usage-limits.test.ts`. Expected: FAIL.**
- [ ] **Step 3: Implement the core part.** In `refreshNow`, skip an account when `only` is set and `a.provider !== only`. With no body the route calls `refresh(undefined)`, as today.
- [ ] **Step 4: Run core: the two files and `src/daemon/wiring.test.ts`. Expected: PASS.**
- [ ] **Step 5: Write the failing web tests** in `usageLimits.test.ts` (add `refreshedAt: {}` to the `setState` of `beforeEach`).
  - `refreshFor asks one time for one harness in 60 seconds`: with `Date.now` held at `1_000_000`, call `refreshFor('codex')` two times and `refreshFor('claude-code')` one time; `api.refreshUsage` calls equal `[['codex'], ['claude-code']]`. Move the clock by `60_001`; `refreshFor('codex')` makes a third call.
  - `refreshFor keeps the figures when the daemon cannot be asked`: `api.refreshUsage` rejects; the promise resolves and `summary` is unchanged.
- [ ] **Step 6: Run web: `src/stores/usageLimits.test.ts`. Expected: FAIL (`refreshFor` is not a function).**
- [ ] **Step 7: Implement the web part.** `refreshUsage` sends the body `{ harness }` only when a harness is given. `refreshFor` writes `refreshedAt[harness]` before the request, takes the answer through the same path as `refresh`, and catches every error.
- [ ] **Step 8: Run web: the same file. Expected: PASS.**
- [ ] **Step 9: Commit.** `git add packages/core/src packages/web/src && git commit -m "feat(usage): the refresh takes a harness; the web asks at most one time in 60 seconds"`

### Task 4: The New Thread window shows usage in the Account menu

**Files:**
- Modify: `packages/web/src/components/sidebar/NewThreadModal.tsx:150-181` (state), `:627-639` (the Account `SearchSelect`)
- Test: `packages/web/src/components/sidebar/NewThreadModal.test.tsx` (new `describe('NewThreadModal account usage')`)

**Interfaces:**
- Consumes: `accountUsageMeta` (Task 2), `meta` (Task 1), `refreshFor` (Task 3), `useNow` (`hooks/useNow.ts:4`), `usageAccessOf` (`stores/accounts.ts`).

- [ ] **Step 1: Write the failing tests.** Add `getUsageSummary` and `refreshUsage` (both `vi.fn().mockRejectedValue(new Error('none'))`) to the `api` mock of the file. In `beforeEach`: `useUsageLimits.setState({ summary: null, rev: 0, epoch: null, retired: [], refreshedAt: {} })`. Fixtures: `getAccounts` answers a view with `claude: [cli, { id: 'acc-2', label: 'Work' }]` and `codex: [cli, { id: 'cx-1', label: 'Biz', signedIn: false }]`; the store's summary has `claude-code`/`cli` (`asOf: NOW`, 5h 41, wk 59) and `claude-code`/`acc-2` (`asOf: NOW - 2 h`, wk 96).
  - `the closed Account menu shows the usage of the picked account`: `within(await findByRole('combobox', { name: 'Account' })).getByTestId('trigger-meta')` has the text `5h 41% · wk 59%`.
  - `an old figure ends with its age and a figure at 95% is red`: open the menu; the `option-meta` of the `Work` row has the text `wk 96% · 2 h ago` and `style.color === 'var(--color-status-red)'`.
  - `Codex: an account that is not signed in says "sign in"; an account with no figure has no text`: click `getByRole('button', { name: 'Codex' })`, open the menu; the `Biz` row's meta is `sign in`; the `CLI login` row has no `option-meta`.
  - `asks for a refresh of the picked harness, one time for each harness`: `api.refreshUsage` is called with `'claude-code'`; after a click on `Codex`, with `'codex'`; after a click on `Claude Code` the call count stays 2.
  - `the text changes in place when a usage-limits event arrives`: `act(() => useUsageLimits.getState().applyEvent({ type: 'usage-limits', ...summary with five_hour 50 only }))`; the `trigger-meta` text is `5h 50%`.
- [ ] **Step 2: Run web: `src/components/sidebar/NewThreadModal.test.tsx`. Expected: FAIL (no `trigger-meta`).**
- [ ] **Step 3: Implement.**
  - Read `const summary = useUsageLimits((s) => s.summary)` and `const now = useNow(60_000)`.
  - One effect on `[spec.type, accountProvider, !!accounts]`: when the harness has an Account row, call `useUsageLimits.getState().load()` if `summary` is null, then `void useUsageLimits.getState().refreshFor(spec.type)`.
  - For each account option: `const m = accountUsageMeta({ summary, type: spec.type, accountId: a.id, signedOut, model, now })` with `signedOut = a.signedIn === false || usageAccessOf(a)?.state === 'sign-in-needed' || (a.isCli && loginStatus === false)`. Add `meta: m.text, metaTone: m.tone` when `m` is not null. The `Add account…` option gets no meta.
- [ ] **Step 4: Run web: `src/components/sidebar/NewThreadModal.test.tsx src/components/sidebar/NewThreadModal.agySignIn.test.tsx src/components/sidebar/NewThreadModal.capabilities.test.tsx src/components/sidebar/NewThreadModal.installBox.test.tsx`. Expected: PASS. Add the two mocks of Step 1 to another of these files only if it fails for their absence.**
- [ ] **Step 5: Commit.** `git add packages/web/src/components/sidebar && git commit -m "feat(web): the Account menu of the New Thread window shows the usage of each account"`

---

# Part 2: The provider table and the four-provider account model

Part 2 changes no behaviour for Claude and Codex. After it the daemon lists `grok` and `agy` with the CLI login only, and no new provider is addable.

### Task 5: The provider table and the four-provider account store

**Files:**
- Create: `packages/core/src/providers/account-providers.ts`
- Modify: `packages/core/src/auth/accounts.ts:19-20,28,41-43,69-73,85,103-113,145-165,213-244,258-270,301-332`
- Test: `packages/core/src/providers/account-providers.test.ts` (new), `packages/core/src/auth/accounts.test.ts`

**Interfaces:**
- Produces (`account-providers.ts`; its only import is `import type { AgentType } from './agent-types.js'`, so the web can import it as `web/src/lib/harnesses.ts` imports `catalog.ts`):

```ts
export const ACCOUNT_PROVIDERS = ['claude', 'codex', 'grok', 'agy'] as const;
export type AccountProvider = (typeof ACCOUNT_PROVIDERS)[number];
export type FolderAccountProvider = Exclude<AccountProvider, 'claude'>;
export interface AccountProviderSpec {
  type: AgentType;        // the terminal type of its threads; also the `provider` of a usage snapshot
  title: string;          // 'Claude' | 'Codex' | 'Grok' | 'Antigravity'
  harnessTitle: string;   // 'Claude Code' | 'Codex' | 'Grok' | 'Antigravity'
  folder: string | null;  // null | 'codex-accounts' | 'grok-accounts' | 'agy-accounts'
  env: (dir: string) => Record<string, string>;  // the environment of a thread on the added account at `dir`
  resumeSurvivesSwitch: boolean;                 // false: a change of account drops `external_id`
  addable: boolean;                              // "Add account…" is offered
}
export const ACCOUNT_PROVIDER_SPECS: Record<AccountProvider, AccountProviderSpec>;
export function isAccountProvider(v: unknown): v is AccountProvider;
export function accountProviderOfType(type: string): AccountProvider | null;
```

  Values in this task: `claude` (`claude-code`, `env: () => ({})`, survives, addable); `codex` (`codex`, `env: (dir) => ({ CODEX_HOME: dir })`, does not survive, addable); `grok` (`grok`, `env: () => ({})`, survives, not addable); `agy` (`antigravity`, `env: () => ({})`, survives, not addable). Tasks 9 and 13 set `env` and `addable` for Grok and Antigravity.

- Produces (`accounts.ts`): it re-exports `ACCOUNT_PROVIDERS` and `AccountProvider`; `accountProviderOf` stays as a name for `accountProviderOfType`. `FileShape` gains `grok` and `agy` lists. `CLI_LABEL` has four entries with the same text.

```ts
export interface FolderAccount { id: string; label: string; email?: string; dir: string; addedAt: string }
export type CodexAccount = FolderAccount;
export interface AccountsView { claude: PublicAccount[]; codex: PublicAccount[]; grok: PublicAccount[]; agy: PublicAccount[]; defaults: Record<AccountProvider, string> }
// AccountsStore
constructor(dataDir: string, realHome?: string)   // realHome defaults to os.homedir(); Task 13 uses it
addFolderAccount(provider: FolderAccountProvider, label: string): FolderAccount   // default label `${title} account`
accountDir(provider: FolderAccountProvider, id: string): string | null
updateFolderAccount(provider: FolderAccountProvider, id: string, patch: { email?: string; label?: string }): void
signedIn(provider: 'codex' | 'grok', id: string): boolean   // `<dir>/auth.json` exists
```

  `addCodex`, `codexHome`, `updateCodex` and `codexSignedIn` stay and call the generic methods.

- [ ] **Step 1: Write the failing tests.**
  - `account-providers.test.ts`: `['claude-code','codex','grok','antigravity','opencode','shell'].map(accountProviderOfType)` equals `['claude','codex','grok','agy',null,null]`; every spec's `type` is in `AGENT_TYPES`; the folders equal `[null,'codex-accounts','grok-accounts','agy-accounts']`; `ACCOUNT_PROVIDER_SPECS.codex.env('/d/x')` equals `{ CODEX_HOME: '/d/x' }`.
  - `accounts.test.ts`, change the first test: `view().grok` and `view().agy` have the ids `['cli']`; `defaults` equals `{ claude: 'cli', codex: 'cli', grok: 'cli', agy: 'cli' }`; `spawnEnv` of `grok`, `antigravity` and `opencode` with `{}` equals `{}`.
  - `reads an accounts.json of 4.21, which has no grok and no agy`: write `{ claude: [], codex: [one row c1], defaults: { codex: 'c1' } }`; `view().grok` has `['cli']` and `defaultId('codex') === 'c1'`.
  - `it.each(['codex','grok','agy'])('a %s account is a folder under the data dir…')`: `addFolderAccount(p, 'Work').dir === path.join(dir, spec.folder, id)` and it is a directory; `view()[p]` has kinds `['cli','folder']`; `setDefault`, then `rename(p, id, 'Team')` is read back by a new store; `remove(p, id)` is true, the folder is gone, `defaultId(p) === 'cli'`.
  - `a pinned account that is gone runs on the default`: `spawnEnv('codex', { accountId: 'gone' })` equals `{}`.
- [ ] **Step 2: Run core: `src/providers/account-providers.test.ts src/auth/accounts.test.ts`. Expected: FAIL (module not found; `view().grok` undefined).**
- [ ] **Step 3: Implement.** In `spawnEnv` the provider is `accountProviderOfType(type) ?? (isAccountProvider(config?.signIn) ? config.signIn : null)`. The Claude branch stays as it is. Every other provider: `cli` gives `{}`; an added account gives `ACCOUNT_PROVIDER_SPECS[provider].env(dir)`. `has`, `rename` and `remove` find the list by provider; `remove` deletes the folder for each folder provider. Make folders as `addCodex` does today (`agentDirFor`, `agentMkdir` under privilege separation).
- [ ] **Step 4: Run core: the two files. Expected: PASS.**
- [ ] **Step 5: Commit.** `git add packages/core/src/providers packages/core/src/auth && git commit -m "feat(accounts): one provider table; the account store holds Claude, Codex, Grok and Antigravity"`

### Task 6: The daemon reads the table

**Files:**
- Modify: `packages/core/src/routes/accounts.ts:31,83-103`; `packages/core/src/server-routes.ts:267`; `packages/core/src/daemon/build.ts:827`; `packages/core/src/daemon/wire-limits.ts:89-98,140-143`; `packages/core/src/limits/gauge.ts:30`; `packages/core/src/sessions/thread-settings-service.ts:196-198,224`; `packages/core/src/sessions/thread-spawner.ts:758-760`; `packages/core/src/structured/acp-manager.ts:373`; `packages/core/src/structured/agy-manager.ts:264`
- Test: `packages/core/tests/routes/accounts.test.ts`, `packages/core/tests/sessions/settings-characterization.test.ts:134`, `packages/core/src/structured/grok-manager.test.ts`, `packages/core/src/structured/agy-manager.test.ts`

**Interfaces:**
- Produces: `GET /api/accounts` answers `{ claude, codex, grok, agy, defaults, claudeFullSignIn, addable }`; `addable: AccountProvider[]` lists the providers whose spec has `addable: true`. A `grok` row carries `signedIn` (`undefined` for `cli`) and `threadCount`; an `agy` row carries `threadCount`. The four shared routes (`PUT /:provider/default`, `PATCH /:provider/:id`, `GET /:provider/:id/threads`, `DELETE /:provider/:id`) take four providers. `PATCH /api/terminals/:id/account` takes every thread type that `accountProviderOfType` knows; another type answers `409 'This thread type has no accounts'`. A `system/auth_required` frame of a Grok or Antigravity thread carries `accountId`.

Left as they are, by decision: `endless/signed-out.ts:14` (Chat's sign-in pill: Chat on Grok or Antigravity is a non-goal), `assist/run.ts`, `packages/sdk/index.d.ts`, `packages/web/src/plugins/facade.ts` (their `harness` is the model-assist harness, not an account provider), and the `['claude', 'codex']` loop at `build.ts:467`.

- [ ] **Step 1: Write the failing tests.**
  - `accounts.test.ts`, `lists four providers and says which take a new account`: `grok` and `agy` ids are `['cli']`; `defaults` has four keys with `cli`; `addable` equals `['claude', 'codex']`.
  - `the shared routes take grok and agy`: `PUT /api/accounts/grok/default { id: 'cli' }` is 200; `PATCH /api/accounts/agy/cli { label: 'Google main' }` answers that label in `agy[0]`; `GET /api/accounts/grok/cli/threads` is `[]`; `DELETE /api/accounts/agy/cli` is 400; `PUT /api/accounts/opencode/default` is 404.
  - `settings-characterization.test.ts:134`: the refused thread becomes an `opencode` thread and the message becomes `'This thread type has no accounts'`. New beside it: a `grok` thread and `switchAccount(id, 'nope')` with a directory that knows only `cli` answers `{ status: 404, message: 'Unknown account' }`.
  - `grok-manager.test.ts` and `agy-manager.test.ts`, one test each (`the sign-in frame names the account of the thread`): start with `accountId: 'g2'` in the spawn options, make the fake agent fail with its sign-in error, and expect `accountId: 'g2'` on the `auth_required` frame.
- [ ] **Step 2: Run core: the four files. Expected: FAIL.**
- [ ] **Step 3: Implement.**
  - `routes/accounts.ts`: `isProvider` is `isAccountProvider`; `GET /` builds `grok` and `agy` as it builds `codex`, without the identity read.
  - `server-routes.ts`: `typeOf = (p) => ACCOUNT_PROVIDER_SPECS[p].type`. `build.ts`: `providerOfType = accountProviderOfType`.
  - `wire-limits.ts`: `accountRefs` loops `ACCOUNT_PROVIDERS` with the spec's `type` as `provider`. `limitAccount` for an added account: Claude and Codex as today; every other type `acct:${accountId}`.
  - `gauge.ts`: `PROVIDER_NAME` gains `grok: 'Grok'`, `antigravity: 'Antigravity'`.
  - `thread-settings-service.ts`: the type test is `accountProviderOfType(terminal.type) === null`; line 224 drops `external_id` when `!ACCOUNT_PROVIDER_SPECS[provider].resumeSurvivesSwitch` (today Codex only).
  - `thread-spawner.ts:758`: set `accountId` when `accountProviderOfType(terminal.type)` is not null.
  - `acp-manager.ts`, `agy-manager.ts`: keep `opts.accountId` on the session and pass it to `authRequiredFrame`.
- [ ] **Step 4: Run core: the four files and `src/daemon/wiring.test.ts tests/daemon/chat-signed-out.test.ts tests/endless/signed-out.test.ts tests/sessions/facade-parity.test.ts src/limits/gauge.test.ts`. Expected: PASS.**
- [ ] **Step 5: Commit.** `git add packages/core && git commit -m "refactor(accounts): the routes, the wiring, the account switch and the sign-in frame read the provider table"`

### Task 7: The web reads the table

**Files:**
- Create: `packages/web/src/lib/accountProviders.ts` (re-exports the table and its types from `../../../core/src/providers/account-providers`)
- Modify: `packages/web/src/api/types.ts:717,727`, `packages/web/src/api/client.ts:570-574`, `packages/web/src/lib/hostCopy.ts:76-79`, `packages/web/src/stores/accounts.ts:30-32`, `packages/web/src/components/sidebar/NewThreadModal.tsx:178,623,637`, `packages/web/src/components/settings/AccountsSection.tsx:36-41,275-276`, `packages/web/src/components/common/AccountSwitchModal.tsx:17,64-68,76`, `packages/web/src/components/mobile/AllThreadsView.tsx:84,203`
- Test: `packages/web/src/stores/accounts.test.ts` (new), `NewThreadModal.test.tsx`, `AccountsSection.test.tsx`, `AccountSwitchModal.test.tsx`, `packages/web/src/components/tabs/chat/SignedOutCard.test.tsx:130`

**Interfaces:**
- Produces: web `AccountProvider` is the core type. `AccountsView` is `{ claude: Account[]; codex: Account[]; grok?: Account[]; agy?: Account[]; defaults: Record<AccountProvider, string>; claudeFullSignIn?: boolean; addable?: AccountProvider[] }`. An older daemon sends no `grok` and no `agy`; every control then shows nothing for them. `canAddAccount(view: AccountsView | null, p: AccountProvider): boolean` in `stores/accounts.ts` = `view.addable?.includes(p) ?? (p === 'claude' || p === 'codex')`. `accountDisplayLabel(provider: AccountProvider, label, isCli)`.

- [ ] **Step 1: Write the failing tests.**
  - `stores/accounts.test.ts`: `accountProviderOf` maps the six types as in Task 5. `canAddAccount` with a view that has no `addable` gives `[true, true, false, false]` for the four providers, and `true` for `grok` when `addable` has it. `threadAccount(view, { type: 'grok', config: { accountId: 'g2' } })` equals `{ id: 'g2', label: 'Second', pinned: true }`.
  - `NewThreadModal.test.tsx`, `Grok on an older daemon (no grok list) has no Account row`: `getAccounts` answers `cliOnly`; after a click on `Grok`, `queryByRole('combobox', { name: 'Account' })` is absent. `Grok with a list that is not addable shows the CLI login and no "Add account…"`: with `grok: [cli]` and `addable: ['claude','codex']`, the open menu has the `CLI login` option and no `Add account` option.
  - `AccountsSection.test.tsx`: with `grok` and `agy` lists and `addable: ['claude','codex']`, the page has the groups `Grok` and `Antigravity` and no button `Add Grok account`; with no `grok` key there is no group `Grok`.
  - `AccountSwitchModal.test.tsx`: a Grok thread with `grok: [cli, { id: 'g2', label: 'Second' }]` lists both accounts; the note for `Second` is `This thread restarts under “Second” and resumes its session.`.
  - `SignedOutCard.test.tsx:130`: the test keeps its case (no `grok` list: no Switch account). New: with `grok: [cli, g2]` and a frame with `accountId: 'g2'`, the card names `Second` and offers Switch account.
- [ ] **Step 2: Run web: the five files. Expected: FAIL.**
- [ ] **Step 3: Implement.**
  - `stores/accounts.ts`: `accountProviderOf = accountProviderOfType`; `threadAccount` returns `null` when `view[provider]` is absent.
  - `client.ts` `getAccounts`: map the display label over each list that the answer has; keep `grok` and `agy` absent when the daemon sent none.
  - `NewThreadModal.tsx`: `accountProvider = accountProviderOfType(spec.type)`; the row shows when `accounts?.[accountProvider]` is a list; `Add account…` shows when `canAddAccount(accounts, accountProvider)`.
  - `AccountsSection.tsx`: `PROVIDER_TITLE` from the table; `MARK` gains `grok` and `agy` (`HARNESS_MARK.grok`, `HARNESS_MARK.antigravity`); render a list for each provider whose list is present; the Add button shows when `canAddAccount(view, p)`.
  - `AccountSwitchModal.tsx`: `HARNESS_NAME` from `harnessTitle`; the note ends `…with a fresh ${title} session. Its Dispatch history stays.` when `!resumeSurvivesSwitch`, else `…and resumes its session.`; the refusal sentence is `This thread type has no accounts.`.
  - `AllThreadsView.tsx`: `PROVIDER_TITLE` from the table; line 203 uses `accountProviderOf(t.type)`.
- [ ] **Step 4: Run web: the five files and `src/components/layout/usageGauge.test.ts`. Expected: PASS.**
- [ ] **Step 5: Commit.** `git add packages/web/src && git commit -m "refactor(web): the account controls read the provider table"`

---

# Part 3: Grok accounts

### Task 8: Owner test: `GROK_AUTH_PATH` or a whole `GROK_HOME`

No code. The engineer does this with the owner in the owner's terminal: it needs a real second Grok account. It selects **outcome A** (`GROK_AUTH_PATH`) or **outcome B** (a whole `GROK_HOME`) for Tasks 9 and 10.

**Files:**
- Modify: this plan ("Result of Task 8").

Already measured (spec section 3): `GROK_AUTH_PATH=<absent file> grok models` prints "You are not authenticated." with the real home in place. Not yet known: that `grok login` writes to the path, that the first login stays as it is, and that `grok agent stdio` obeys the variable.

- [ ] **Step 1: Prepare.**

```bash
T="$HOME/.dispatch-grok-test"; mkdir -p "$T"; chmod 700 "$T"
grok --version
shasum -a 256 "$HOME/.grok/auth.json" > "$T/first.sha"
```

- [ ] **Step 2: Sign in to the SECOND account through the variable, then check.**

```bash
GROK_AUTH_PATH="$T/auth.json" grok login
test -s "$T/auth.json" && echo "A1 pass"           # the login wrote the file at the path
shasum -a 256 -c "$T/first.sha" && echo "A2 pass"   # the first login did not change
GROK_AUTH_PATH="$T/auth.json" grok models           # A3 passes: a list of models
grok models                                         # A4 passes: a list of models
```

- [ ] **Step 3: Test the two commands that a thread runs.**

```bash
GROK_AUTH_PATH="$T/absent.json" grok --single "Reply with the one word ok"   # A5 passes: a not-authenticated error
GROK_AUTH_PATH="$T/auth.json"  grok --single "Reply with the one word ok"    # A6 passes: the reply
acp() { printf '%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{"fs":{"readTextFile":false,"writeTextFile":false}},"clientInfo":{"name":"dispatch","title":"Dispatch","version":"2.0.0"}}}' \
  '{"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":"'"$T"'","mcpServers":[]}}'; sleep 10; }
acp | GROK_AUTH_PATH="$T/absent.json" grok agent --always-approve stdio   # A7 passes: id 1 or id 2 answers an authentication error
acp | GROK_AUTH_PATH="$T/auth.json"  grok agent --always-approve stdio    # A8 passes: the answer to id 2 has a "sessionId"
```

  If A7 answers a `sessionId` (Grok checks the login at the first prompt only), run both again and type a third line after the answer to id 2: `{"jsonrpc":"2.0","id":3,"method":"session/prompt","params":{"sessionId":"<the id>","prompt":[{"type":"text","text":"Reply with the one word ok"}]}}`. A7 then passes when id 3 ends with an authentication error, and A8 when id 3 gives a reply.

- [ ] **Step 4: Record the shape of the login file, key names only.** `jq -r 'paths(scalars) | map(tostring) | join(".")' "$T/auth.json"`. Write the key names (never a value) into the result. Name the key that holds an email, if one does.

- [ ] **Step 5: Select the outcome.**
  - **Outcome A:** A1 to A8 all pass.
  - **Outcome B:** A1 or A2 fails, or A7/A8 show that `grok agent stdio` ignores the variable. If A2 failed, the owner first signs the first account in again with `grok login`. Then run the B test:

```bash
mkdir -p "$T/home"; GROK_HOME="$T/home" grok login     # the owner signs in to the SECOND account
shasum -a 256 -c "$T/first.sha" && echo "B1 pass"
ls -A "$T/home"                                         # B2: these names are the login files; write them into the result
GROK_HOME="$T/home" grok models && grok models          # B3 passes: both list models
```

  - **Stop:** B1 or B3 fails too. Grok cannot keep two logins apart on this Mac. Skip Tasks 9 and 10, tell the owner, and Task 18 says that Grok has no accounts.

- [ ] **Step 6: Clean up and commit the result.** `rm -rf "$T"` unless the owner wants the login for Task 10. The folder never goes into the repo. `git add docs/superpowers/plans/2026-12-08-grok-antigravity-accounts-and-menu-usage.md && git commit -m "docs(plan): result of the Grok login test"`

**Result of Task 8** (the engineer fills this in): Grok version: ___. Outcome: ___. Key names of `auth.json`: ___. Email key: ___. Outcome B only, the login files of a Grok home: ___.

### Task 9: Grok accounts in the daemon

**Files:**
- Modify: `packages/core/src/providers/account-providers.ts` (the `grok` row), `packages/core/src/auth/accounts.ts`, `packages/core/src/routes/accounts.ts:149-153`
- Test: `packages/core/src/auth/accounts.test.ts`, `packages/core/tests/routes/accounts.test.ts`, `packages/core/tests/sessions/account-env-spawn.test.ts` (new; model it on `tests/sessions/key-delivery.test.ts`, which captures the environment of a PTY start and of a structured start)

**Interfaces:**
- Consumes: Tasks 5 and 6; the result of Task 8.
- Produces: the `grok` row: `env: (dir) => ({ GROK_AUTH_PATH: `${dir}/auth.json` })`, `addable: true`. The route `POST /codex` becomes `POST /:provider` with the body `{ label }`: it answers `201 { id, label }` for an addable folder provider and 404 for `claude` or a provider that is not addable. `parseGrokAuth(text: string): { email?: string } | null` and `AccountsStore.grokIdentity(id: string): { email?: string } | null` read the email at the key that Task 8 recorded. If Task 8 recorded no email key, do not write these two (spec 5.2: the email shows "when it holds one").

- [ ] **Step 1: Write the failing tests.**
  - `accounts.test.ts`, `a Grok account runs a thread, and its sign-in thread, on its own login file`: for `g = addFolderAccount('grok', 'Second')` and `env = { GROK_AUTH_PATH: path.join(g.dir, 'auth.json') }`: `spawnEnv('grok', { accountId: g.id })` and `spawnEnv('shell', { signIn: 'grok', accountId: g.id })` equal `env`; `spawnEnv('grok', {})` equals `{}`; `signedIn('grok', g.id)` is false, and true after `auth.json` is written.
  - `a Grok account whose folder was deleted by hand still names its path`: after `fs.rmSync(g.dir, { recursive: true })`, `spawnEnv` still equals `env` (the CLI then says "not authenticated"; the thread never runs on the first login).
  - With an email key from Task 8: `parseGrokAuth` of a made-up file of that shape gives `{ email: 'a@example.com' }`; text that is not JSON gives `null`.
  - `routes/accounts.test.ts`, `adds a Grok account, lists it as not signed in, and removes it`: `POST /api/accounts/grok { label: 'Second' }` is 201; `GET` has `addable` with `grok` and `grok[1]` matching `{ label: 'Second', kind: 'folder', signedIn: false }`; `DELETE` is 200; `POST /api/accounts/agy` is 404.
  - `account-env-spawn.test.ts`, wired with `svc.setAccountEnv((type, config) => accounts.spawnEnv(type, config))` and a real `AccountsStore` in a temp folder: `Grok Pretty: the agent process gets GROK_AUTH_PATH of the account`; `Grok CLI: the PTY gets GROK_AUTH_PATH of the account and its per-thread GROK_HOME`; `a Grok thread with no account gets no GROK_AUTH_PATH`.
- [ ] **Step 2: Run core: the three files. Expected: FAIL (`spawnEnv` gives `{}`; `POST /grok` is 404).**
- [ ] **Step 3: Implement.** Outcome A needs no change in `thread-spawner.ts`: both starts already spread `accountEnv` (lines 377-380 and 801-803). `GET /` adds the Grok email from `grokIdentity` when that function exists.
- [ ] **Step 4: Run core: the three files and `tests/auth/route-policy-completeness.test.ts`. Expected: PASS. If the completeness test names the new route, register it where its message says.**
- [ ] **Step 5: Commit.** `git add packages/core && git commit -m "feat(accounts): Grok accounts: a folder for each login, GROK_AUTH_PATH for its threads and its sign-in thread"`

**Outcome B changes this task.** The `grok` row's `env` is `(dir) => ({ GROK_HOME: dir })`. Build `link-entries.ts` first (its interface and tests are in Task 12). Add `AccountsStore.prepare` (Task 13 defines it); for a Grok account it calls `linkEntries(path.join(realHome, '.grok'), dir, <the login files of the Task 8 result>)`. Call `accounts.prepare(type, config)` in the `accountEnv` wrapper at `build.ts:837`. At `thread-spawner.ts:538` and `spawn-injection.ts:164`, `realHome` becomes the account's `GROK_HOME` when the thread has one, so the per-thread home links the account's home. The tests of Step 1 expect `GROK_HOME` in place of `GROK_AUTH_PATH`; the CLI test expects that `auth.json` in the per-thread home is a link into the account folder.

### Task 10: Grok accounts in the web, and the check with the owner

**Files:**
- Modify: `packages/web/src/api/client.ts:584`, `packages/web/src/lib/cliSignIn.ts:11-16`, `packages/web/src/components/tabs/chat/signInFlow.tsx:52-56`, `packages/web/src/components/tabs/chat/SignedOutCard.tsx`, `packages/web/src/components/sidebar/NewThreadModal.tsx:184-218,642-686`, `packages/web/src/components/settings/AccountsSection.tsx:278-300`
- Test: `NewThreadModal.test.tsx`, `AccountsSection.test.tsx`, `SignedOutCard.test.tsx`

**Interfaces:**
- Consumes: `POST /api/accounts/grok` (Task 9).
- Produces: `api.accountsAdd(provider: 'codex' | 'grok' | 'agy', label: string): Promise<{ id: string; label: string }>` (`accountsAddCodex` stays and calls it). `startCliSignIn(sessionId, provider, harnessLabel, account?: { id: string; label: string })`: with an account, the thread's config is `{ signIn: provider, accountId: account.id }` and its label is `Sign in — ${harnessLabel} (${account.label})`. `openCliSignInThread(sessionId, type, account?)` passes it on.

- [ ] **Step 1: Write the failing tests** (the `api` mock gains `accountsAdd: vi.fn().mockResolvedValue({ id: 'g2', label: 'Second' })`; the view has `grok: [cli]` and `addable` with `grok`).
  - `NewThreadModal.test.tsx`, `adds a Grok account: the row is made, then the sign-in thread of that account opens`: click `Grok`, `pickAccount(/Add account/)`, type `Second` into `getByLabelText('Account name')`, click `Add and sign in`; `api.accountsAdd` was called with `('grok', 'Second')`; `api.createTerminal` was called with `('s1', { type: 'shell', label: 'Sign in — Grok (Second)', config: { signIn: 'grok', accountId: 'g2' } })`; `onCreated` was called with `('t-new', 's1')`.
  - `a picked Grok account that is not signed in offers its sign-in thread`: with `grok: [cli, { id: 'g2', label: 'Second', signedIn: false }]`, pick `Second`; the panel `account-signin` has the button `Sign in to Second`; a click calls `createTerminal` with `config: { signIn: 'grok', accountId: 'g2' }`.
  - `AccountsSection.test.tsx`: `Add Grok account` with the name `Second` calls `api.accountsAdd('grok', 'Second')`, then `createTerminal` in the first project of `useProjects`. With no project, no thread is made and the sheet says `Open a project, then use Sign in on this account.`. The page of a Grok account with `signedIn: false` has the row `Sign in to Grok`.
  - `SignedOutCard.test.tsx`: a Grok thread on account `g2`: Sign in calls `createTerminal` with `config: { signIn: 'grok', accountId: 'g2' }`. On `cli`: `config: { signIn: 'grok' }`, as today.
- [ ] **Step 2: Run web: the three files. Expected: FAIL.**
- [ ] **Step 3: Implement.** The add panel for `grok` in the New Thread window is the name field and one button, `Add and sign in` (the Codex button's style). It calls `accountsAdd`, reloads the accounts, picks the new account, then does what `signIn()` (line 330) does today, with the account. In `SignedOutCard.tsx`, pass the thread's account to `openCliSignInThread` when it is not the CLI login.
- [ ] **Step 4: Run web: the three files. Expected: PASS.**
- [ ] **Step 5: Commit.** `git add packages/web/src && git commit -m "feat(web): add a Grok account and sign it in"`
- [ ] **Step 6: Check by hand, with the owner** (spec section 7), on the test daemon of Task 19 Step 3 with `grok` on its PATH.
  1. `shasum -a 256 "$HOME/.grok/auth.json"` (the real home). Keep the value.
  2. New Thread, Grok, Account, `Add account…`, name it, `Add and sign in`. The owner signs in to the second account in the thread.
  3. The Account menu lists the account. Start a Grok thread on it and send a message. Expected: a reply.
  4. Thread menu, `Switch account…`, pick the CLI login. Expected under the fake HOME: the thread restarts and shows the signed-out card. Switch back. Expected: the thread continues its conversation.
  5. Run the hash of item 1 again. Expected: the same value.
  6. Record the result: `git commit --allow-empty -m "test(accounts): Grok account check with the owner: <result>"`.

---

# Part 4: Antigravity accounts

### Task 11: Owner test: a second Google login

No code. The engineer does this with the owner in the owner's terminal: it needs a real second Google account and one restart of the Mac. It selects **outcome N** (accounts with no cost), **outcome K** (accounts with the keychain cost) or **outcome API** (API-key accounts).

**Files:**
- Modify: this plan ("Result of Task 11").

Already measured (spec section 3): the login is one item of the macOS login keychain (service `gemini`, account `antigravity`). `HOME=<empty folder> agy usage --json` says "Please sign in to view account usage." `HOME=<folder whose only entry is a link to the real Library> agy usage --json` prints the first account's usage.

- [ ] **Step 1: Build the test folder by hand.** It is under the home folder, not a temp folder, because it must survive a restart.

```bash
D="$HOME/.dispatch-agy-test"; F="$D/acct"; mkdir -p "$F/Library" "$F/.gemini"; chmod 700 "$D"
agy --version
agy usage --json > "$D/first-before.json"        # the first account
for e in "$HOME"/* "$HOME"/.[!.]*; do n="$(basename "$e")"; case "$n" in .gemini|Library|.dispatch-agy-test) ;; *) ln -s "$e" "$F/$n";; esac; done
for e in "$HOME/Library"/*; do n="$(basename "$e")"; [ "$n" = Keychains ] || ln -s "$e" "$F/Library/$n"; done
ls -la "$HOME/.gemini" > "$D/gemini-before.txt"  # names, sizes and times only
HOME="$F" agy usage --json                       # expected: "Please sign in to view account usage."
```

  `$F/.gemini` is empty on purpose: each file that the sign-in makes there holds or marks a login.

- [ ] **Step 2: Sign in to the SECOND account in the folder.** `HOME="$F" agy acp --login`. The owner opens the link, picks the second Google account and pastes the code. If macOS shows a keychain window, write down its exact text. Then record where the login went:

```bash
find "$F/.gemini" -type f | sed "s|$F/.gemini/||"            # L1: the login files (names into the result)
ls -A "$F/Library/Keychains" 2>/dev/null                     # L2: a keychain that the sign-in made, if any
ls -la "$HOME/.gemini" | diff - "$D/gemini-before.txt"       # L3: expected no change in the real .gemini
```

- [ ] **Step 3: The four pass conditions.**

```bash
agy usage --json           > "$D/first-after.json"    # P1
HOME="$F" agy usage --json > "$D/second.json"         # P2
```

  - **P1 passes** when `first-after.json` has `"status":"SUCCESS"` and the same `reset_time` values as `first-before.json`.
  - **P2 passes** when `second.json` has `"status":"SUCCESS"` and a `reset_time` or a `remaining_fraction` that differs from the first account's. If both are equal by chance, run P3 and read both again: only the second account's fraction moves.
  - **P3 passes** when each of these two, run at the same time in two terminals, prints a `result` line with no error:

```bash
{ printf '%s\n' '{"event":"user","message":{"content":"Count from 1 to 20, one number on each line."}}'; sleep 90; } | agy --input-format stream-json --output-format stream-json
{ printf '%s\n' '{"event":"user","message":{"content":"Count from 1 to 20, one number on each line."}}'; sleep 90; } | HOME="$F" agy --input-format stream-json --output-format stream-json
```

  - **P4 passes** when, after a restart of the Mac, P1 and P2 pass again with no new sign-in.

- [ ] **Step 4: Look for a way with no keychain cost** (only when P1 to P4 pass and L1 lists a file).

```bash
ln -s "$HOME/Library/Keychains" "$F/Library/Keychains" 2>/dev/null || echo "L2 made a real Keychains folder: N1 and N2 fail"
HOME="$F" agy usage --json      # N1 passes: this still reports the SECOND account
agy usage --json                # N2 passes: this still reports the FIRST account
for e in "$HOME/.gemini"/* "$HOME/.gemini"/.[!.]*; do n="$(basename "$e")"; [ -e "$e" ] && [ ! -e "$F/.gemini/$n" ] && ln -s "$e" "$F/.gemini/$n"; done
HOME="$F" agy usage --json      # S1 passes: with the rest of the real .gemini linked, this still reports the SECOND account
```

  If a login file of L1 is inside a folder that the real `.gemini` also has, that folder stays real in `$F`; link its other entries one by one.

- [ ] **Step 5: Test a conversation across accounts.** Take the conversation id from the `init` line of the first P3 run. Run the second P3 command with `--conversation <id>` added and the content `What was the last number?`. **C1 passes** when the answer is 20. C1 sets `resumeSurvivesSwitch` of the `agy` row in Task 13.

- [ ] **Step 6: Select the outcome.**

  | Outcome | When | What ships |
  | --- | --- | --- |
  | **N** (no cost) | P1 to P4, S1, N1 and N2 pass | `Library` is one link; `.gemini` is a real folder with the L1 files left out |
  | **K** (keychain cost) | P1 to P4 and S1 pass; N1 or N2 fails | `Library` is a real folder with `Keychains` left out; the account row and the release note state the cost |
  | **API** | P1, P2, P3, P4 or S1 fails | Task 15 in place of Tasks 12 to 14 |

  If P1 failed, the owner first signs the first account in again with `agy acp --login`.

- [ ] **Step 7: Clean up and commit the result.** `rm -rf "$HOME/.dispatch-agy-test"` (it holds a login). `git add docs/superpowers/plans/2026-12-08-grok-antigravity-accounts-and-menu-usage.md && git commit -m "docs(plan): result of the Antigravity second-login test"`

**Result of Task 11** (the engineer fills this in): `agy` version: ___. Outcome: ___. L1 login files, relative to `.gemini`: ___. L2: ___. Keychain window text: ___. P1 ___ P2 ___ P3 ___ P4 ___ N1 ___ N2 ___ S1 ___ C1 ___.

### Task 12: The home folder of an Antigravity account

**Outcome N, K:** do this task. **Outcome API:** skip it (unless Grok outcome B needs `link-entries.ts`).

**Files:**
- Create: `packages/core/src/providers/link-entries.ts`, `packages/core/src/providers/agy-account-home.ts`
- Test: `packages/core/src/providers/link-entries.test.ts`, `packages/core/src/providers/agy-account-home.test.ts`

**Interfaces:**
- Produces:

```ts
// link-entries.ts
/** Make `dir` mirror `realDir` with symlinks. `holes` are paths relative to `realDir` that get no link.
 *  An entry with a hole below it, or one that `realFolders` names, is a real folder, mirrored the same way. */
export function linkEntries(realDir: string, dir: string, holes: readonly string[], realFolders?: readonly string[]): void;

// agy-account-home.ts
export const AGY_LOGIN_FILES: readonly string[];   // the L1 list of Task 11, relative to `.gemini`
export const AGY_LINK_KEYCHAINS: boolean;          // outcome N: true; outcome K: false
export interface AgyAccountHomeSpec { dir: string; realHome: string; loginFiles?: readonly string[]; linkKeychains?: boolean }
export function refreshAgyAccountHome(spec: AgyAccountHomeSpec): void;
```

- [ ] **Step 1: Write the failing tests.**
  - `link-entries.test.ts`, with a temp `real` folder (`a.txt`, `sub/b.txt`, `sub/secret.json`, `keep/c.txt`) and an empty `dir`:
    - `links every entry; a hole gets no link; the folder above a hole is real and mirrored`: after `linkEntries(real, dir, ['sub/secret.json'])`, `readlinkSync(dir/a.txt) === real/a.txt`; `dir/sub` is a real directory; `dir/sub/b.txt` is a link to `real/sub/b.txt`; `dir/sub/secret.json` is absent; `dir/keep` is a link.
    - `a named real folder is a real folder`: `linkEntries(real, dir, [], ['keep'])` makes `dir/keep` a directory and `dir/keep/c.txt` a link.
    - Review Focus 1, `a second run follows the real folder`: add `real/new.txt`, remove `real/a.txt`, run again; `dir/new.txt` is a link and `lstatSync(dir/a.txt)` throws.
    - Review Focus 1, `a real file in the mirror is never replaced or removed`: write the real files `dir/sub/secret.json` (`mine`) and `dir/a.txt` (`mine too`), run with the hole; both keep their content and `real/a.txt` keeps its own.
    - `a link at a place that is now a hole is removed`: run with no holes, then with `['a.txt']`; `lstatSync(dir/a.txt)` throws.
    - `an absent real folder and a second run do not throw`.
  - `agy-account-home.test.ts`, with a fake real home (`.zshrc`, `.gemini/GEMINI.md`, `.gemini/login.json`, `Library/Preferences/p`, `Library/Keychains/login.keychain-db`):
    - `outcome K` (`loginFiles: ['login.json'], linkKeychains: false`): `.zshrc` is a link; `.gemini` is a directory, `.gemini/GEMINI.md` a link, `.gemini/login.json` absent; `Library` is a directory, `Library/Preferences` a link, `Library/Keychains` absent; `statSync(dir).mode & 0o777` is `0o700`.
    - `outcome N` (`linkKeychains: true`): `readlinkSync(dir/Library) === realHome/Library`.
    - `a keychain that the sign-in made in the account folder stays`: make the real file `dir/Library/Keychains/k`, run again with `linkKeychains: false`; the file keeps its content.
- [ ] **Step 2: Run core: the two files. Expected: FAIL (modules not found).**
- [ ] **Step 3: Implement.** `linkEntries`, for each entry `name` of `realDir` (an unreadable `realDir` is an empty one):
  1. `name` is a hole: remove a symlink at `dir/name` if there is one; leave anything else; continue.
  2. A hole starts with `name/`, or `realFolders` has `name`: make `dir/name` a real folder with mode `0o700` (remove a symlink that is there first), and recurse with the holes and real folders below it.
  3. Else: `dir/name` is absent: make the link. It is a symlink to another target: re-point it. It is a real file or folder: leave it.

  After the entries: remove each symlink in `dir` whose target does not exist. Every file system call is best effort (`try`/`catch`), as `linkRealHome` in `grok-home.ts` is.

  `refreshAgyAccountHome`: make `dir` with mode `0o700`, then call `linkEntries(realHome, dir, [...loginFiles.map((f) => `.gemini/${f}`), ...(linkKeychains ? [] : ['Library/Keychains'])], ['.gemini', ...(linkKeychains ? [] : ['Library'])])`. The defaults are `AGY_LOGIN_FILES` and `AGY_LINK_KEYCHAINS`, set from the result of Task 11.

  Known and accepted: the data dir is inside the real home, so the link `.dispatch` leads back to the account folder. A tool reaches it only through a symlink.
- [ ] **Step 4: Run core: the two files. Expected: PASS.**
- [ ] **Step 5: Commit.** `git add packages/core/src/providers && git commit -m "feat(accounts): the home folder of an Antigravity account: links to the real home, with the login left out"`

### Task 13: Antigravity accounts in the daemon

**Outcome N, K:** do this task. **Outcome API:** skip it.

**Files:**
- Modify: `packages/core/src/providers/account-providers.ts` (the `agy` row), `packages/core/src/auth/accounts.ts`, `packages/core/src/auth/agy-login.ts`, `packages/core/src/setup/detect.ts`, `packages/core/src/routes/accounts.ts`, `packages/core/src/routes/setup.ts:43`, `packages/core/src/server-routes.ts:259,268`, `packages/core/src/daemon/build.ts:673-678,837`
- Test: `packages/core/src/auth/accounts.test.ts`, `packages/core/tests/auth/agy-login.test.ts`, `packages/core/tests/routes/accounts.test.ts`, `packages/core/tests/routes/agy-setup.test.ts`, `packages/core/tests/sessions/account-env-spawn.test.ts`

**Interfaces:**
- Consumes: Task 12; the result of Task 11.
- Produces:
  - Table: `agy` gets `env: (dir) => ({ HOME: dir })`, `addable: true`, and `resumeSurvivesSwitch` = the C1 result.
  - `AccountsStore.prepare(type: string, config: Record<string, unknown> | null | undefined): void`. For an added Antigravity account it calls `refreshAgyAccountHome({ dir, realHome: this.realHome })`. For every other account it does nothing. It never throws.
  - `AgyLogin.start(target?: { accountId: string; env: Record<string, string> }): Promise<LoginSession>`; `AgyLogin.status(accountId?: string): LoginSession | null` answers the session of that target only (no argument: the CLI login only). `AgyLoginDeps.spawn(command, args, env?)`; `AgyLoginDeps.signedIn(env?)`. The session of an account carries `accountId`.
  - `setup/detect.ts`: `agySignedInWith(env: Record<string, string>): Promise<boolean | 'unknown'>` runs `agy models` with that env and reads it with the `agy` rule of `AUTH_PROBES`.
  - `AccountsRouteExtras` gains `agyLogin?: Pick<AgyLogin, 'start' | 'status' | 'submit' | 'cancel'>`, `agyEnv?: (accountId: string) => Record<string, string>`, `agySignedIn?: (accountId: string) => Promise<boolean | 'unknown'>`.
  - Routes: `POST /api/accounts/agy { label }` (the add of Task 9); `POST /api/accounts/agy/:id/login` answers the `LoginSession`; `POST /api/accounts/agy/:id/login/code { code, id? }`; `GET /api/accounts/agy/:id/login` answers `{ session }`; `DELETE /api/accounts/agy/:id/login`. The policy is that of `routes/setup.ts:91-117` (`ownerOnlyStrict`; `ownerOnlyStrictRead` for the `GET`). The id `cli` answers `400`; an unknown id 404; no `agyLogin` 501.
  - `GET /api/accounts`: an `agy` row carries `signedIn` from `agySignedIn`, bounded by `PROFILE_WAIT_MS` (`routes/accounts.ts:29`) and kept for 30 seconds for each account. `addable` leaves `agy` out when `privsep()` is on, as `writeGrokHome` writes no links then.
  - One `AgyLogin` for the daemon: `build.ts` makes it and gives it to `createSetupRouter` (which makes its own today, `routes/setup.ts:43`) and to the accounts router.

- [ ] **Step 1: Write the failing tests.**
  - `accounts.test.ts` (store `new AccountsStore(dir, realHome)`; the fake real home has `.zshrc` with the text `z` and `Library/Keychains/k`):
    - `an Antigravity account runs a thread with HOME set to its folder, and prepare builds the links`: `spawnEnv('antigravity', { accountId: g.id })` equals `{ HOME: g.dir }`; `spawnEnv('antigravity', {})` equals `{}`; after `prepare('antigravity', { accountId: g.id })`, `readlinkSync(g.dir/.zshrc) === realHome/.zshrc`; `prepare('antigravity', {})` and `prepare('codex', { accountId: 'x' })` do not throw.
    - Review Focus 2, `removing an Antigravity account deletes its folder and no file of the real home`: after `prepare` and `remove('agy', g.id)`, `g.dir` is gone, `realHome/.zshrc` still reads `z`, and `realHome/Library/Keychains/k` exists.
  - `agy-login.test.ts` (the fake child of the file):
    - `a sign-in for an account runs agy with the environment of that account`: `start({ accountId: 'g2', env: { HOME: '/acct/g2' } })` calls `deps.spawn(bin, ['acp', '--login'], { HOME: '/acct/g2' })`; after `submit`, `deps.signedIn` was called with `{ HOME: '/acct/g2' }`; the session has `accountId: 'g2'`.
    - `status answers for its own target only`: `status('g2')` is the session; `status()` and `status('g3')` are null.
    - Review Focus 5, `a sign-in for another account ends the first`: `a = start(g2)`, `b = start(g3)`; `b.id !== a.id`; `submit('CODE-A', a.id)` rejects with `AGY_LOGIN_MSG.notWaiting`; the second child's stdin got no text; `status('g2')` is null.
    - `a start for the same target gives back the attempt that waits`: the ids are equal.
  - `routes/accounts.test.ts`, with an `agyLogin` stub, `agyEnv: (id) => ({ HOME: `/h/${id}` })`, `agySignedIn: async () => false`, `adds an Antigravity account and signs it in with the code`: `POST /api/accounts/agy` is 201; the row has `signedIn: false`; `POST …/:id/login` calls `agyLogin.start({ accountId: id, env: { HOME: `/h/${id}` } })`; `POST …/:id/login/code { code: 'X', id: 's1' }` calls `agyLogin.submit('X', 's1')`; `POST /api/accounts/agy/cli/login` is 400; an unknown id is 404. Each call sets `Sec-Fetch-Site: same-origin`.
  - `account-env-spawn.test.ts`, `Antigravity: the agy process gets HOME of the account, and the account home is built before the start`: the wired `accountEnv` calls `accounts.prepare` first; the captured env has `HOME === g.dir` and `g.dir/.zshrc` is a link.
  - `agy-setup.test.ts`, `the setup routes show the CLI login only`: after `start({ accountId: 'g2', … })`, `GET /api/setup/signin/agy` answers `{ session: null }`.
- [ ] **Step 2: Run core: the five files. Expected: FAIL.**
- [ ] **Step 3: Implement.**
  - `agy-login.ts`: keep the target on the live attempt. `start` gives back the waiting attempt only when its target is the same (`accountId` equal, or both absent); else it starts new, which cancels the old one. `submit` passes the target's env to `signedIn`.
  - `build.ts`: `agyEnv(id)` runs `accounts.prepare('antigravity', { accountId: id })`, then returns `childEnv(spawnEnv.current(), accounts.spawnEnv('antigravity', { accountId: id }), { BROWSER: 'true' })`. `agySignedIn(id)` is `agySignedInWith(agyEnv(id))`.
  - `build.ts:837`: the `accountEnv` wrapper calls `accounts.prepare(type, config)` before it reads `spawnEnv`. This is the "made again at each start" of spec 5.3.
- [ ] **Step 4: Run core: the five files and `tests/auth/route-policy-completeness.test.ts`. Expected: PASS.**
- [ ] **Step 5: Commit.** `git add packages/core && git commit -m "feat(accounts): Antigravity accounts: a home folder for each login, HOME for its threads, the in-app sign-in with an account"`

### Task 14: Antigravity accounts in the web

**Outcome N, K:** do this task. **Outcome API:** skip it.

**Files:**
- Modify: `packages/web/src/api/client.ts`, `packages/web/src/components/setup/CliAppSignIn.tsx`, `packages/web/src/components/sidebar/NewThreadModal.tsx:642-686`, `packages/web/src/components/settings/AccountsSection.tsx`, `packages/web/src/components/tabs/chat/SignedOutCard.tsx:101`
- Test: `packages/web/src/components/sidebar/NewThreadModal.agySignIn.test.tsx`, `AccountsSection.test.tsx`, `SignedOutCard.test.tsx`

**Interfaces:**
- Consumes: the routes of Task 13; `api.accountsAdd` (Task 10).
- Produces: `api.accountsAgyLogin(id)`, `api.accountsAgyLoginCode(id, code, sessionId?)`, `api.accountsAgyLoginStatus(id)`, `api.accountsAgyLoginCancel(id)`. `CliAppSignIn` gains `accountId?: string`; with it, the component uses these four calls in place of `api.cliSignIn*`. Exported from `AccountsSection.tsx`: `AGY_KEYCHAIN_NOTE = 'Threads on this account cannot read your macOS keychain. A tool that keeps its login there (gh, git over HTTPS with the keychain helper) is signed out in them. SSH keys and files work.'`

- [ ] **Step 1: Write the failing tests.**
  - `NewThreadModal.agySignIn.test.tsx` (view with `agy: [cli]` and `addable` with `agy`), `adds an Antigravity account and signs it in here, then picks it`: Antigravity, `Add account…`, name `Second`, `Add and sign in`; `api.accountsAdd('agy', 'Second')`, then `api.accountsAgyLogin('a2')`; the link shows; a pasted code calls `api.accountsAgyLoginCode('a2', 'CODE', <session id>)`; the Account menu then shows `Second`, and Start pins `config.accountId === 'a2'`.
  - `a picked Antigravity account that is not signed in shows its sign-in in the "account-signin" panel`.
  - `AccountsSection.test.tsx`: the page of an added Antigravity account has the row `Sign in to Antigravity` when `signedIn === false`. **Outcome K:** the page has a row `Keychain` whose hint is `AGY_KEYCHAIN_NOTE`, and the add sheet shows the same sentence above its button. **Outcome N:** the sentence is absent.
  - `SignedOutCard.test.tsx`: an Antigravity thread on account `a2`: Sign in calls `api.accountsAgyLogin('a2')`; on `cli` it calls `api.cliSignInStart('agy')`, as today.
- [ ] **Step 2: Run web: the three files. Expected: FAIL.**
- [ ] **Step 3: Implement.** The add panel for `agy` in the New Thread window is the name field and the button `Add and sign in`. After the add it shows `<CliAppSignIn provider="agy" accountId={id} label="Antigravity" onDone={…} />`; `onDone` reloads the accounts and picks the account, as `codexSignInEnded` does.
- [ ] **Step 4: Run web: the three files. Expected: PASS.**
- [ ] **Step 5: Commit.** `git add packages/web/src && git commit -m "feat(web): add an Antigravity account and sign it in with Google"`
- [ ] **Step 6: Check by hand, with the owner**, on the test daemon of Task 19 Step 3 with `agy` on its PATH. Add an account and sign in to the second Google account. Start an Antigravity thread on it and send a message: expected a reply. In the owner's own terminal, `agy usage --json`: expected the first account. Switch a running thread to the other account and back: expected the conversation continues (or starts new, when C1 failed). Record the result: `git commit --allow-empty -m "test(accounts): Antigravity account check with the owner: <result>"`.

### Task 15: API-key accounts for Antigravity

**Outcome API only.** For outcome N and K, skip this task.

**Files:**
- Modify: `packages/core/src/providers/account-providers.ts`, `packages/core/src/auth/accounts.ts`, `packages/core/src/routes/accounts.ts`, `packages/core/src/daemon/build.ts:451,837`, `packages/web/src/api/types.ts:724`, `packages/web/src/api/client.ts`, `packages/web/src/components/sidebar/NewThreadModal.tsx`, `packages/web/src/components/settings/AccountsSection.tsx`
- Test: `packages/core/src/auth/accounts.test.ts`, `packages/core/tests/routes/accounts.test.ts`, `packages/web/src/components/sidebar/NewThreadModal.agySignIn.test.tsx`

**Interfaces:**
- Produces: an `agy` row is `{ id, label, secretName: string, addedAt }` (no `dir`). `AccountKind` gains `'key'`. `AccountsStore.addAgyKey(label: string, secretName: string)`; `AccountsStore.setSecretSource(fn: (name: string) => string | null)`. `spawnEnv('antigravity', { accountId })` gives `{ GEMINI_API_KEY: <the value> }`, or `{ GEMINI_API_KEY: 'dispatch-secret-not-found' }` when the secret does not resolve. `POST /api/accounts/agy { label, secretName }` answers 201; a `secretName` that fails `^[A-Z][A-Z0-9_]*$` answers 400. The public row has `kind: 'key'` and never the value. `addable` has `agy`. `api.accountsAdd('agy', label, { secretName })`.

- [ ] **Step 1: Test, with the owner, that `agy` reads the variable.** The owner types a Gemini API key into the shell variable `K`.

```bash
E="$(mktemp -d)"
HOME="$E" GEMINI_API_KEY="$K" agy models                  # G1 passes: a list of models
GEMINI_API_KEY="dispatch-secret-not-found" agy models    # G2 passes: a key or sign-in error, NOT the list of the first account
```

  **Stop conditions.** G1 fails: Antigravity ships with no accounts; go to Task 16 and tell the owner. G2 fails (a bad key falls back to the keychain login): stop and ask the owner, because a thread with a missing secret would run on the first account.

- [ ] **Step 2: Write the failing tests.**
  - `an API-key account starts a thread with GEMINI_API_KEY from its secret, and never shows the value`: with `setSecretSource((n) => n === 'GEMINI_WORK' ? 'key-value' : null)` and `k = addAgyKey('Work', 'GEMINI_WORK')`: `spawnEnv('antigravity', { accountId: k.id })` equals `{ GEMINI_API_KEY: 'key-value' }`; `JSON.stringify(view())` does not contain `key-value`; `view().agy[1]` matches `{ label: 'Work', kind: 'key' }`.
  - `a secret that does not resolve never runs the thread on the first Google login`: `spawnEnv` equals `{ GEMINI_API_KEY: 'dispatch-secret-not-found' }`.
  - Route: `POST /api/accounts/agy { label: 'Work', secretName: 'GEMINI_WORK' }` is 201; `{ secretName: 'bad name' }` is 400.
  - Web: the add panel for Antigravity has the fields `Account name` and `Secret name`, the note `An API-key account is billed for each use. It shows no usage figure.`, and the button `Add`; it calls `api.accountsAdd('agy', 'Work', { secretName: 'GEMINI_WORK' })`.
- [ ] **Step 3: Run core and web: the three files. Expected: FAIL.**
- [ ] **Step 4: Implement.** `build.ts` keeps a `Map<string, string>` of secret values by name. It fills the map with `secretsService.getSecret(name)` for each `agy` row at start, in `accounts.onChange` and in `secretsService.onChange`, and gives `(name) => map.get(name) ?? null` to `setSecretSource`.
- [ ] **Step 5: Run core and web: the three files. Expected: PASS.**
- [ ] **Step 6: Commit.** `git add packages/core packages/web && git commit -m "feat(accounts): Antigravity API-key accounts: a row names a secret, a thread starts with GEMINI_API_KEY"`

---

# Part 5: Usage sources

### Task 16: The Antigravity usage poll

**Outcome N, K:** as written. **Outcome API:** the poll reads the CLI login only; skip an account that has a `secretName`.

**Files:**
- Create: `packages/core/src/limits/agy-poll.ts`
- Modify: `packages/core/src/limits/snapshot.ts:13-18,147-152`, `packages/core/src/limits/gauge.ts:54-74,130-156,200-220,548-571,596-606`, `packages/core/src/daemon/wire-limits.ts:153-165`, `packages/core/src/routes/usage-limits.ts:11`
- Modify: `packages/web/src/api/types.ts:668-678`, `packages/web/src/components/layout/usageGauge.ts:12-13,249-286`
- Test: `packages/core/src/limits/agy-poll.test.ts` (new), `packages/core/src/limits/gauge.test.ts`, `packages/core/src/limits/snapshot.test.ts`, `packages/web/src/components/layout/usageGauge.test.ts`

**Interfaces:**
- Produces:

```ts
// snapshot.ts
export interface UsageGroup { name: string; window: string; usedPercent: number; resetsAt: number | null }
// ProviderExtras gains: groups?: UsageGroup[]   (it rides to SummaryProvider and to the web's UsageSummaryProvider)

// agy-poll.ts
export function parseAgyUsage(text: string): { windows: LimitWindows; groups: UsageGroup[] } | null;
export interface AgyPollDeps {
  snapshots: LimitSnapshots;
  accountFor: (provider: string, accountId?: string) => string;
  env: (accountId: string) => Record<string, string>;    // the env of a thread of this account, on the daemon's own
  now?: () => number;
  run?: (accountId: string) => Promise<string | null>;   // for tests: the text that `agy usage --json` printed
}
export type AgyPoll = (accountId?: string) => Promise<boolean>;
export function createAgyPoll(d: AgyPollDeps): AgyPoll;

// gauge.ts
// GaugeDeps gains: polls?: Record<string, (accountId: string) => Promise<boolean>>   // by terminal type
// DEFAULTS gains: pollMs: 5 * MIN
```

- [ ] **Step 1: Write the failing tests.** Fixtures in `agy-poll.test.ts`:

```ts
// The real `agy usage --json` answer, 2026-12-08.
const ONE = JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [{ name: 'Gemini Models', description: 'x', buckets: [{ id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.9734207987785339, reset_time: '2026-12-16T01:02:20Z' }] }] } } });
const group = (name: string, remaining: unknown, reset = '2026-12-16T01:02:20Z') => ({ name, buckets: [{ id: 'w', window: 'weekly', remaining_fraction: remaining, reset_time: reset }] });
const many = (...groups: unknown[]) => JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups } } });
```

  - `a weekly bucket is the seven_day window`: `parseAgyUsage(ONE)` has `windows.seven_day.usedPercent` close to `2.65792` (4 digits), `resetsAt === Date.parse('2026-12-16T01:02:20Z')`, and one group `{ name: 'Gemini Models', window: 'weekly', … }`.
  - `with more than one group, seven_day is the group with the most used`: `many(group('Gemini Models', 0.9), group('Other Models', 0.4, '2026-12-17T00:00:00Z'))` gives `windows.seven_day` equal to `{ usedPercent: 60, resetsAt: Date.parse('2026-12-17T00:00:00Z') }` and groups `[['Gemini Models', 10], ['Other Models', 60]]` (rounded).
  - `a bucket of another window keeps the name of its window`: a `daily` bucket gives `Object.keys(windows)` equal to `['daily']`.
  - Review Focus 3, `it.each` gives `null`: the text `Please sign in to view account usage.`; a status `ERROR` with a good group; `many()`; a bucket with no `remaining_fraction`; `group('G', 'half')`.
  - Review Focus 3, `a fraction outside 0 to 1 is held; a reset that is not a date is null`: `1.2` gives `usedPercent` 0; `-0.1` gives 100; the reset `'soon'` gives `resetsAt: null`.
  - `the poll records the snapshot of the account; a read with no figure keeps the earlier one` (in-memory db with `initSchema`, `run` returns a variable): `poll('a2')` is true and `snaps.get('antigravity', 'acct:a2', 'a2').groups` has length 1; with the signed-out sentence, `poll('a2')` is false and the earlier `seven_day` figure is still read.
  - `snapshot.test.ts`: `record` with `extras: { groups }` keeps `groups`; a later record with no extras carries them forward, as `spend` is.
  - `gauge.test.ts`: `a poll of a provider runs for each of its accounts, at most one time in pollMs` (refs `antigravity`/`cli` and `a2`, `polls: { antigravity: spy }`: one `tick()` calls the spy with `'cli'` and `'a2'`; a second `tick()` adds no call). `an idle Mac is not polled, but an account with no figure is` (after `pollMs`, with figures recorded and no thread active in `claudeIdleMs`: no call; with no figure: a call). `refreshNow reads the polled providers, and the harness filter holds` (`refreshNow('antigravity')` calls the spy for both accounts and never the Claude reader). `the summary of an Antigravity account carries its groups`.
  - Web `usageGauge.test.ts`: `ringModels` for an `antigravity` entry with two `groups` has one row for each group by name, no `weekly` row, and `main` is the group with the most used. With one group: one `weekly` row. `entryName` gives `Antigravity`.
- [ ] **Step 2: Run core: `src/limits/agy-poll.test.ts src/limits/snapshot.test.ts src/limits/gauge.test.ts`; web: `src/components/layout/usageGauge.test.ts`. Expected: FAIL.**
- [ ] **Step 3: Implement.**
  - `parseAgyUsage`: `JSON.parse` in a `try`; require `status === 'SUCCESS'`; walk `command.data.groups[].buckets[]`. A bucket counts when `remaining_fraction` is a finite number. The window key is `seven_day` for `window === 'weekly'`, else the bucket's `window` (else its `id`). `usedPercent` is `(1 - remaining_fraction) * 100` held to 0 to 100, at full precision. For one key, keep the window with the most used. No counted bucket gives `null`.
  - `createAgyPoll`: the default `run` is `execFile(agyCommand(), ['usage', '--json'], { env: d.env(accountId), timeout: 15_000 })` (`agyCommand` is in `setup/agy-path.js`); it gives the stdout also when the exit code is not 0. Record with `snapshots.record('antigravity', d.accountFor('antigravity', accountId), windows, now(), undefined, true, { groups }, accountId)`.
  - `gauge.ts`: a generic `maybePoll()` in `tick`, beside `maybePollCodex`, with maps keyed `${provider}|${accountId}`. Its activity rule is the Claude rule (`claudeIdleMs`); the refresh at the window's open covers an idle Mac. `refreshNow` adds the polls. `providerSummary` copies `groups`. The alerts need no change: `seven_day` is in `COUNTED`.
  - `wire-limits.ts`: `polls: { antigravity: pollAgy }` among the `remote` readers, with `env: (id) => { accounts.prepare('antigravity', { accountId: id }); return childEnv(i.spawnEnv(), accounts.spawnEnv('antigravity', { accountId: id })); }` (for outcome API there is no `prepare`).
  - `routes/usage-limits.ts`: `REPORTING` gains `'antigravity'`.
  - Web: `UsageSummaryProvider` gains `groups?`; `PROVIDER_NAME` gains `antigravity: 'Antigravity'`; `MARK` gains `grok: 'G'` and `antigravity: 'A'`; `ringModels` replaces the `seven_day` row by one row for each group when `groups` has more than one weekly group.
- [ ] **Step 4: Run core and web: the files of Step 2, and web `src/components/sidebar/accountUsageMeta.test.ts`. Expected: PASS.**
- [ ] **Step 5: Commit.** `git add packages/core/src packages/web/src && git commit -m "feat(usage): Antigravity usage from agy usage --json, for each account"`

### Task 17: Grok usage: investigation with a stop condition

The engineer does Steps 1 and 2 with the owner. The limit for the investigation is two hours of work.

**Files:**
- Modify: this plan ("Result of Task 17"). Only when a source is found: Create `packages/core/src/limits/grok-poll.ts` and its test; Modify `packages/core/src/daemon/wire-limits.ts`, `packages/core/src/routes/usage-limits.ts:11`.

Already measured: `grok usage --json` printed "Error: `grok usage` can't show your plan's usage here yet. Run /usage inside grok instead." Its help says that it "needs Grok's background service".

- [ ] **Step 1: Test the command with the background service running.** `grok --help` and `grok usage --help` name the way to start the service. Start it as the help says, then run `grok usage --json > /tmp/d422/grok-usage.json 2>&1`. **Source 1 is found** when the output is JSON that has, for a plan limit, a used or a remaining figure and a reset time.
- [ ] **Step 2: Test the ACP session.** Start a Grok Pretty thread on the test daemon of Task 19 Step 3 and send one message. Read the frames that the agent sent: set a temporary `console.log` of each `sessionUpdate` name in `structured/acp-manager.ts`, or read the thread's event ring. **Source 2 is found** when a frame (for example `usage_update`) carries a plan limit: a percent or a fraction of a limit, with a window or a reset time. Token counts and a cost are not a plan limit. Remove the temporary log.
- [ ] **Step 3: Select.**
  - **A source is found** (Source 1 before Source 2): build `createGrokPoll` on the model of Task 16: `parseGrokUsage(text)` against the recorded output (saved as a fixture with no account data in it), a test for each field of the recorded shape, the Review Focus 3 cases, `polls: { grok: pollGrok }`, and `'grok'` in `REPORTING`. For Source 2, record from the frame in `wire-limits.ts` as the Claude `rate-limit` listener does. Commit: `feat(usage): Grok usage from <the source>`.
  - **Stop:** neither source gives a plan limit, or the two hours end. Write no code. Grok rows show no figure (Task 2 gives no text for an account with no entry). Task 18 writes the sentence into the docs and the facts list.
- [ ] **Step 4: Commit the result.** `git add docs/superpowers/plans/2026-12-08-grok-antigravity-accounts-and-menu-usage.md && git commit -m "docs(plan): result of the Grok usage investigation"`

**Result of Task 17** (the engineer fills this in): Source 1: ___. Source 2: ___. Decision: ___.

---

# Part 6: Docs and the end checks

### Task 18: Docs and the facts for the release note

**Files:**
- Modify: `docs/providers.md:88-99` (Troubleshooting), `:120` (Grok), `:219-272` (Antigravity), `:311` (Checks before a release)
- Modify: `docs/usage-limit-coverage.md` (the sections "Grok chat" and "Not covered")
- Create: `docs/superpowers/plans/2026-12-08-grok-antigravity-accounts-release-facts.md`

No other accounts doc exists. The release note `docs/releases/v4.22.0.md` and the version bump belong to the release step, not to this plan.

- [ ] **Step 1: `docs/providers.md`.**
  - Grok, new section "More than one Grok account": where to add one (New Thread, Account, `Add account…`; Settings › Accounts); the login is the file `~/.dispatch/grok-accounts/<id>/auth.json` and a thread gets `GROK_AUTH_PATH` (or the outcome B text); `~/.grok` and its login do not change; config, plugins, memory and sessions are shared, so a thread can change account and continue.
  - Antigravity, new section "More than one Google account", for the outcome of Task 11. N or K: the folder `~/.dispatch/agy-accounts/<id>` stands in for the home folder (`HOME`); what is linked; the sign-in from the app. K: the sentence `AGY_KEYCHAIN_NOTE`. API: a row names a secret, the thread gets `GEMINI_API_KEY`, the billing is for each use.
  - Troubleshooting, "Switching accounts / re-auth": name Settings › Accounts and `Switch account…` for the four harnesses.
  - Checks before a release: add the checks of Task 10 Step 6 and Task 14 Step 6.
- [ ] **Step 2: `docs/usage-limit-coverage.md`.** Add "Antigravity": the source `agy usage --json`, one read in 5 minutes for each account while a thread was active, a weekly window, the group with the most used. Change "Grok chat" and "Not covered" to the result of Task 17.
- [ ] **Step 3: Write the facts file.** One line for each fact, with the outcome filled in:
  1. The Account menu of the New Thread window shows usage beside each account: `5h 41% · wk 59%`, percent used. A figure older than 15 minutes ends with its age. The text is yellow at the warning level and red at 95%.
  2. The closed menu shows the figure of the picked account. The window asks for new figures when it opens, at most one time in 60 seconds for a harness.
  3. Grok accounts: how to add one; the mechanism (Task 8 outcome); the Grok version tested.
  4. Grok usage: the source, or "Grok gives no source for plan usage; Grok rows show no figure" (Task 17).
  5. Antigravity accounts: the outcome of Task 11; for K the keychain cost sentence; for API "pay-as-you-go, no usage figure"; the `agy` version tested.
  6. Antigravity usage: a weekly figure; with more than one model group the menu shows the group with the most used.
  7. An added account shares the rules, MCP servers and conversations of the first (spec call 8); whether a conversation continues after a change of account (C1).
  8. Not in this release: OpenCode accounts; an added Codex account in Pretty mode; Chat on a Grok or Antigravity account; an automatic pick of the account with the most left.
  9. API: `POST /api/usage-limits/refresh` takes `{ harness }`; `GET /api/accounts` has `grok`, `agy` and `addable`; a summary entry can have `groups`.
  10. Downgrade: a 4.21 daemon drops the Grok and Antigravity rows from `accounts.json` at its next save. The account folders stay on disk.
- [ ] **Step 4: Commit.** `git add docs && git commit -m "docs: Grok and Antigravity accounts, Antigravity usage, and the facts for the 4.22.0 release note"`

### Task 19: Full suites and the checks on a test daemon

**Files:** none, unless a check fails.

- [ ] **Step 1: Types and lint.** `pnpm typecheck > /tmp/d422/typecheck.log 2>&1; echo $?` and `pnpm lint > /tmp/d422/lint.log 2>&1; echo $?`. Expected: both exit 0.
- [ ] **Step 2: The full suites, one time.**

```bash
(cd packages/core && env -u DISPATCH_API -u DISPATCH_AUTH pnpm exec vitest run) > /tmp/d422/core-full.log 2>&1; echo $?
(cd packages/web && pnpm exec vitest run) > /tmp/d422/web-full.log 2>&1; echo $?
```

  Expected: exit 0 for both. A core failure with "socket hang up", 404, 401 or 501 from a reused port is a known flake: run that file alone three times before you call it a failure. If a test run that you did not start is alive, wait for it.

- [ ] **Step 3: Build in the worktree and start a test daemon** (the rules are in `.claude/skills/verify/SKILL.md`).

```bash
pnpm build > /tmp/d422/build.log 2>&1; echo $?
mkdir -p /tmp/d422/home
HOME=/tmp/d422/home PORT=3987 DISPATCH_TELEMETRY=0 DISPATCH_WEB_DIST="$PWD/packages/web/dist" node packages/core/dist/server.js > /tmp/d422/daemon.log 2>&1 &
```

  Expected: the log has `Dispatch server listening on port 3987` (this start proves the `.js` import extensions), and its `Serving web client from` line names the worktree. If port 3987 is busy, use another free port. Then `curl -fsS http://localhost:3987/api/accounts`: expected the keys `claude`, `codex`, `grok`, `agy`, `defaults`, `addable`.

- [ ] **Step 4: Check the menu by hand** at `http://localhost:3987`. Open New Thread. With a fake HOME there are no figures: each row has no text. Check the look in a 320 px wide phone view with an account name of 30 letters: the label stays readable and the meta sits under it, not cut. The Account control has no emoji.
- [ ] **Step 5: Stop the test daemon** that you started: `lsof -ti :3987 | xargs kill`. Kill no other process.
- [ ] **Step 6: Commit a fix only if a check failed**, with the test that shows the failure. Do not push, tag or release.
