# Facts for the 4.22.0 release note: Grok and Antigravity accounts, and usage in the Account menu

Plan: `2026-12-08-grok-antigravity-accounts-and-menu-usage.md`. This file is input for the release
note `docs/releases/v4.22.0.md`, which the release step writes. It is not the release note.

**Test state.** The owner has no second Grok account and no second Google account ("i just want the
functionality there. we can test later"). So the owner tests (plan Tasks 8 and 11), the by-hand
checks of Tasks 10 and 14, and the Grok usage investigation (Task 17) are NOT done. The code is built
on Grok outcome A (`GROK_AUTH_PATH`) and Antigravity outcome K (`AGY_LINK_KEYCHAINS = false`, an
empty `.gemini`, no known login file). Grok and Antigravity accounts are built but not yet tested
with a second login. The steps for a person with two accounts are in `docs/providers.md` ("Test with
a second Grok login", "Test with a second Google login", and "Checks before a release" items 9 to 11).

1. The Account menu of the New Thread window shows usage beside each account: `5h 41% · wk 59%`,
   percent used. A figure older than 15 minutes ends with its age (`· 2 h ago`). The text is yellow
   at the warning level of Settings › Usage limits and red at 95% or more. An account that is not
   signed in says `sign in`; an account with no figure has no text.
2. The closed menu shows the figure of the picked account. The window asks for new figures when it
   opens, at most one time in 60 seconds for a harness (`POST /api/usage-limits/refresh` with
   `{ harness }`). The text changes in place when new figures arrive.
3. Grok accounts: add one in the New Thread window (Grok, Account, `Add account…`, `Add and sign in`)
   or in Settings › Accounts (`Add account` on the Grok group). The login of an added account is
   `~/.dispatch/grok-accounts/<id>/auth.json`; a thread of the account starts with `GROK_AUTH_PATH`
   set to it (outcome A, assumed). `~/.grok` and its login do not change. The Grok version tested:
   not tested with a real CLI. Built but not yet tested with a second login.
4. Grok usage: Grok gives no source for plan usage; Grok rows show no figure. (`grok usage --json`
   prints "can't show your plan's usage here yet"; the investigation of Task 17, with Grok's
   background service and the ACP session, is not done.)
5. Antigravity accounts: outcome K is assumed, not tested. An added account's folder
   `~/.dispatch/agy-accounts/<id>` stands in for the home folder (`HOME`); its `Library` links every
   entry of the real `Library` except `Keychains`, and its `.gemini` is empty. The keychain cost:
   "Threads on this account cannot read your macOS keychain. A tool that keeps its login there (gh,
   git over HTTPS with the keychain helper) is signed out in them. SSH keys and files work." The sign
   in runs in the app (`agy acp --login` with the account's `HOME`). Not offered on a box with
   privilege separation. The `agy` version tested: not tested with a real CLI. Built but not yet
   tested with a second login.
6. Antigravity usage: a weekly figure for each account, from `agy usage --json` (one read in 5
   minutes for each account while an Antigravity thread is active; one first read for an account
   with no figure; a read when the New Thread window opens on Antigravity). With more than one model
   group, the menu, the ring and the warning show the group with the most used, and the Usage sheet
   shows one row for each group. Tested against the recorded print of the CLI login and a stand-in
   `agy`, not against an added account.
7. Shared state. An added Grok account shares config, plugins, memory and sessions with the first
   (one `~/.grok`), so a Grok thread that changes account continues its conversation. An added
   Antigravity account does NOT share the global Antigravity rules, MCP servers or conversations of
   the first in this release: its `.gemini` is empty until the login files are known (spec call 8 is
   not met yet). A change of account on an Antigravity thread starts a new conversation
   (`resumeSurvivesSwitch: false`, the safe value until test C1).
8. Not in this release: OpenCode accounts; an added Codex account in Pretty mode; Chat on a Grok or
   Antigravity account; an automatic pick of the account with the most left; API-key accounts for
   Antigravity (Task 15, only for outcome API); a usage figure for Grok.
9. API: `POST /api/usage-limits/refresh` takes `{ harness }` (a terminal type; an unknown one is
   400). `GET /api/accounts` has `grok`, `agy` and `addable` (the providers that offer
   `Add account…`). `POST /api/accounts/:provider { label }` adds a Codex, Grok or Antigravity
   account. The Antigravity sign-in of an account: `POST|GET|DELETE /api/accounts/agy/:id/login` and
   `POST /api/accounts/agy/:id/login/code`. A usage summary entry can have `groups`
   (`{ name, window, usedPercent, resetsAt }[]`). `GET /api/usage-limits?terminalId=` reports
   Antigravity threads (`supported: true`).
10. Downgrade: a daemon of 4.21 or older drops the Grok and Antigravity rows from `accounts.json` at
    its next save (its `load` keeps only `claude`, `codex`, `defaults` and `cliLabels`). The account
    folders (`grok-accounts`, `agy-accounts`) stay on disk. After a downgrade and then an upgrade
    again, the rows are gone: a thread that was pinned to a dropped account keeps its `accountId`, but
    that account no longer exists, so the thread runs on the default login of its harness (the CLI
    login, unless another default is set). Add the account again and pin the thread to it.
