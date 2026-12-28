# Agent providers: Claude Code, Codex, OpenCode & Grok

> The in-app setup wizard **and the New Thread modal** auto-detect whether `claude`, `codex`
> and `grok` are installed and signed in. A harness whose CLI is missing is greyed out, with
> an **Install** button that runs the command below for you. Installing never signs you in —
> the login step is interactive and you run it yourself.
> This page is the detailed reference behind that.

Dispatch drives coding agents by spawning their **command-line tools** inside managed
terminals. It does not bundle or authenticate them — they run as you, the logged-in user.

So for a "Claude Code", "Codex" or "Grok" thread to work, that CLI must be:

1. **installed** and on your `PATH`, and
2. **authenticated** (signed in) as the user who runs the Dispatch daemon.

This is usually already true on a machine you've been using — this doc is here so a fresh
setup (or an agent doing the setup) can verify and reproduce it.

> **Why "as the same user"?** The daemon resolves your **login shell `PATH`** at startup and
> spawns the CLIs as your user, so they pick up the same binaries and the same per-user
> credential stores (`~/.claude`, `~/.codex`, …) you'd get in a normal terminal.

---

## Claude Code

**Install** (pick one):

```bash
# npm (works everywhere Node is installed)
npm install -g @anthropic-ai/claude-code

# or the official installer
curl -fsSL https://claude.ai/install.sh | bash
```

**Authenticate** — run it once interactively and complete the sign-in (Claude subscription or
an Anthropic API key):

```bash
claude            # follow the login prompt the first time
```

**Verify:**

```bash
command -v claude       # should print a path
claude --version
```

Credentials and settings are stored under `~/.claude`. Docs: <https://docs.claude.com/en/docs/claude-code>

### Permissions

Dispatch starts Claude Code in its **auto** permission mode (`--permission-mode auto`). Claude Code's own
safety check lets routine work run. A risky action waits for you, or Claude Code blocks it.

| Choice | Saved as | What Claude Code gets | What happens |
| --- | --- | --- | --- |
| **Auto** (default) | `smart` | `--permission-mode auto` | Routine work runs. A risky action asks you or is blocked. |
| **Ask** | `ask` | `--permission-mode default` | Claude Code asks you before each command, edit and connector. |
| **Skip** | `auto` | `--dangerously-skip-permissions` | Every tool runs. Nothing asks. |

- The default for this computer is in **Settings → Agents → Claude Code → Permissions**. A Pretty thread also
  has its own choice in its header, and that choice wins. A thread takes a new default when it starts or resumes.
- Where a request goes: a CLI thread shows Claude Code's own prompt. A Pretty thread, Control Plane, an agent,
  an automation run and Chat show a card with **Allow once** and **Deny**. The thread or run has the state
  "needs you" until you answer, and you get a push alert if alerts are on. No answer is ever given for you.
- An automation run that waits does not end, and its next scheduled run does not start until you answer or
  stop the run.
- A restart of Dispatch ends a request that waits. A Pretty thread, Control Plane and its agents start again, and
  Claude Code asks again. A CLI thread and Chat stop there: send a message to go on. An automation run ends as
  failed.
- Claude Code before 2.1.111 has no auto mode. Dispatch then starts it in the `default` mode, which asks you.
  Claude Code does the same by itself when the model or your organization does not allow auto mode.
- Dispatch's own rules hold in every mode, Skip included: a Pretty thread and Chat may not stop processes by
  name (`pkill`, `killall`), and Control Plane and role runs keep their limits (for example no `git push`).

**Scheduled runs and helpers.** After the main agent's last turn, a run of a schedule without a role
(**Run now** included) waits up to 2 hours for background helpers (subagents) that still work. Claude
Code's own limit is 10 minutes. To change it, set `CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS` (milliseconds,
`0` for no limit) in the `env` object of `~/.claude/settings.json`; your value wins. A run whose helpers
were stopped by Claude Code is shown as failed. A role run has its own time limit ([roles](roles.md)).

---

## Codex

**Install** (pick one):

```bash
# npm
npm install -g @openai/codex

# or Homebrew
brew install codex
```

**Authenticate** — run it once and sign in (ChatGPT account or an OpenAI API key):

```bash
codex             # follow the login prompt the first time
```

**Verify:**

```bash
command -v codex
codex --version
```

Credentials and settings are stored under `~/.codex`. Docs: <https://developers.openai.com/codex/cli>

Dispatch launches new and resumed Codex terminal threads with `--no-alt-screen`, keeping
the TUI inline with terminal scrollback for easier navigation on mobile.

---

## Troubleshooting

- **"command not found" inside a Dispatch terminal** — the binary isn't on your **login
  shell** `PATH`. Confirm `command -v claude` / `command -v codex` works in a fresh terminal,
  then `dispatch restart` so the daemon re-resolves your `PATH`.
- **A custom login folder on Windows (WSL2)**: the daemon does not read `CODEX_HOME`,
  `CODEX_SQLITE_HOME`, `CLAUDE_CONFIG_DIR`, `GROK_HOME` or `GROK_AUTH_PATH` from your shell. The logon
  task starts it with no rc file, and `dispatch restart` drops these variables so that both starts give
  the same daemon. To give the daemon one of them, add it to the `env` object of
  `~/.dispatch/daemon.json` and run `dispatch restart`. `dispatch install` writes that file again, so
  add the value again after a reinstall.
- **Authenticated in your terminal but not in Dispatch** — make sure the daemon runs as the
  **same user** you authenticated as (the launchd agent installed by `dispatch install` runs
  as you). Re-run the login if needed, then `dispatch restart`.
- **Switching accounts / re-auth** — Claude Code, Codex, Grok and Antigravity can each have more
  than one account in Dispatch. Add, rename, sign in again and remove accounts in
  **Settings › Accounts**. Pick the account of a new thread in the New Thread window (**Account**).
  A thread keeps the account it started on: a later change of the default account does not move it,
  and **Branch** uses the account of the source thread. Move a thread to another account with
  **Switch account…** in the thread menu. An older thread with no saved account is different: a Codex
  thread starts on the login whose folder has its conversation, and that login is then saved. For the
  other tools the conversation does not name a login, so the thread uses the default account each time
  it starts, until you pick one with **Switch account…**. A Branch of such a thread saves the default
  account that the branch starts on. A Codex thread switches to Pretty only when Dispatch can tell that
  its conversation is on the CLI login. If it cannot (no login folder has the conversation, two have it,
  or a folder or the accounts list cannot be read), pick the CLI login with **Switch account…** first: the thread keeps its
  conversation. When a Claude sign-in from a "signed out" card lands in another account than the one of
  the thread, the card offers one button that moves the thread to it. Other threads stay where they are.
  The first
  row of each tool is the CLI login: to change it, run `claude`, `codex`, `grok login` or `agy` in a
  normal terminal and sign in again. Dispatch uses the new login on the next thread it starts.
  An added Codex account works in CLI mode only: all Codex Pretty threads share one process, which
  runs on the CLI login. Dispatch refuses a Codex Pretty thread on an added account.
  Grok and Antigravity accounts are built but not yet tested with a second login (see
  [More than one Grok account](#more-than-one-grok-account) and
  [More than one Google account](#more-than-one-google-account)).

---

## OpenCode

OpenCode runs models from many vendors through [OpenRouter](https://openrouter.ai). Dispatch
drives it over `opencode acp`, so OpenCode threads always use the chat (Pretty) view.

```bash
# the setup wizard's Install button runs this for you
npm install -g --prefix "$HOME/.dispatch/tools" opencode-ai
```

**Sign-in:** OpenCode needs an OpenRouter API key. Run `opencode auth login` once in a normal
terminal and choose OpenRouter, or keep the key in Doppler (default secret name
`OPENROUTER_API_KEY`; change it in **Settings → Agents → OpenCode key**).

**Models:** the New Thread picker lists OpenRouter models. Edit the list in
**Settings → Agents**.

---

## Grok

xAI's **Grok Build** CLI. In beta, and gated to SuperGrok / X Premium+ subscribers.

**Install:**

```bash
curl -fsSL https://x.ai/cli/install.sh | bash
```

It installs to `~/.grok/bin/grok` (symlinked into `~/.local/bin`) and appends a PATH block to
your shell rc. Dispatch also probes those two paths directly, so a Grok installed from the
New Thread modal is usable **without** restarting the daemon.

**Authenticate** — a browser OAuth flow. Run it in any thread: Dispatch relays the sign-in
URL to a banner so you can complete it on your phone (see
[browser-auth-relay.md](browser-auth-relay.md)).

```bash
grok login       # or set XAI_API_KEY for pay-as-you-go via api.x.ai
```

**Verify:**

```bash
command -v grok
grok --version
grok models      # the models this account can actually reach
```

Credentials live in `~/.grok/auth.json`. Docs: <https://docs.x.ai/build/overview>

### What Dispatch uses

Every flag below was read from `grok --help` on **Grok 1.0.3**, not from documentation —
several third-party guides describe a `--yolo` flag that does not exist.

| Purpose | Command |
| --- | --- |
| New thread | `grok --permission-mode bypassPermissions [--model <id>] --session-id <uuid> [prompt]` |
| Resume | `grok --permission-mode bypassPermissions [--model <id>] --resume <id>` |
| Agent run | `grok --permission-mode bypassPermissions --single <prompt>` |

`--permission-mode bypassPermissions` is Grok's analogue of Claude's
`--dangerously-skip-permissions` and Codex's `--dangerously-bypass-approvals-and-sandbox`: a
Dispatch thread is an autonomous agent, not a session that should stop to ask.

### Current limits

These are deliberate gaps, not oversights:

- **No Pretty mode.** Pretty needs a bidirectional protocol translated into the Claude-shaped
  event stream `ChatView` consumes. `grok agent stdio` does speak one (ACP), so this is
  buildable — it is the same project Codex Pretty was. Until then the modal renders Pretty
  disabled for Grok.
- **No resume LIST.** Resuming works — Dispatch assigns the session id at spawn with
  `--session-id`, so a Grok thread relaunches into the same conversation after a daemon
  restart. What is missing is *browsing* prior sessions in the New Thread modal:
  `grok sessions list` could back that, but it prints human text with no JSON output flag.
- **Not offered for scheduled agent runs.** `--single` works, but its `streaming-json` emits
  ACP updates that `RunStreamParser` cannot read yet.

### How Grok is injected

Grok reads Claude Code plugin layouts, so Dispatch writes a plugin holding both injections.
It reaches the CLI through a **per-thread `GROK_HOME`**, not a flag.

> `--plugin-dir` looks like the obvious answer and is a trap: it exists only on the `grok
> agent` **subcommand**. Passing it to the top-level `grok` the PTY runs is a hard startup
> error — `error: unexpected argument '--plugin-dir' found` — and every thread fails to
> launch. That shipped once; the provider test now asserts every flag it emits is one the
> top-level command accepts.

Everything in the per-thread home except `plugins` is symlinked back to the real `~/.grok`,
so the thread keeps the user's credentials, their `config.toml`, and one shared session
store. Only `plugins` is per-thread — sharing it would make every thread load every other
thread's hooks and report status for the wrong terminal.

| Injection | Claude Code | Codex | Grok |
| --- | --- | --- | --- |
| MCP servers | `--mcp-config <file>` | `-c mcp_servers.*` | `.mcp.json` in `$GROK_HOME/plugins/dispatch/` |
| Status hooks | `--settings <file>` | `-c notify=[...]` | `hooks/hooks.json` in the same plugin |
| System prompt | `--append-system-prompt` | `-c developer_instructions` | `--rules` |
| Session id | discovered after spawn | discovered after spawn | assigned with `--session-id` |

Grok's binary carries Claude's full hook vocabulary — `Stop`, `PreToolUse`, `PostToolUse`,
`SubagentStop`, `Idle`, `SessionStart`, `SessionEnd`, `Notification`, `UserPromptSubmit`,
`PreCompact` — so `statusStrategy` is `hooks`, and the events route needs no special case:
`ingest()` sends anything that is not `codex` through `normalizeClaude`, which Grok's
payloads already match.

> The plugin mechanism is documented in the README the installer writes to
> `~/.grok/README.md`, **not** in `grok --help`. An earlier version of this page claimed Grok
> had no hooks and no MCP injection because it was written from `--help` alone — and the
> first fix then used a flag read from the wrong subcommand's help. Check which command a
> flag belongs to, and verify by launching the thing.

### More than one Grok account

> **Status: built, not yet tested with a second login.** The code and its tests use a fake CLI.
> No real `grok` ran with a second account (not tested with a real CLI). Do the
> [test with a second login](#test-with-a-second-grok-login) before you depend on it.

- **Add an account.** In the New Thread window, pick Grok, open **Account** and pick
  **Add account…**. Type a name and tap **Add and sign in**. Or, in **Settings › Accounts**, tap
  **Add account** on the Grok group. Dispatch opens a "Sign in — Grok (name)" thread, which runs
  `grok login` for the new account.
- **Where the login is.** Each added account has the folder
  `~/.dispatch/grok-accounts/<id>`. Its login is the file `auth.json` in that folder. A thread of
  the account starts with `GROK_AUTH_PATH=~/.dispatch/grok-accounts/<id>/auth.json`. A thread on
  the CLI login gets no `GROK_AUTH_PATH`.
- **The first login does not change.** `~/.grok` and its `auth.json` stay as they are.
- **What the accounts share.** Config, plugins, memory and sessions stay in the one `~/.grok`.
  So a thread can change account (**Switch account…**) and continue its conversation.
- **The email.** Dispatch does not show an email for a Grok account: the key that holds an email
  in `auth.json` is not known yet.
- **Usage.** Grok rows show no usage figure. `grok usage --json` prints "can't show your plan's
  usage here yet" and gives no figure for the plan. The investigation of another source (Grok's
  background service, the ACP session) is not done yet.

### Test with a second Grok login

Do this test one time, in your own terminal, with a second Grok account. It needs a real `grok`.
Never print the contents of a login file: compare its hash.

1. Prepare:

   ```bash
   T="$HOME/.dispatch-grok-test"; mkdir -p "$T"; chmod 700 "$T"
   grok --version
   shasum -a 256 "$HOME/.grok/auth.json" > "$T/first.sha"
   ```

2. Sign in to the SECOND account through the variable, then check:

   ```bash
   GROK_AUTH_PATH="$T/auth.json" grok login
   test -s "$T/auth.json" && echo "A1 pass"           # the login wrote the file at the path
   shasum -a 256 -c "$T/first.sha" && echo "A2 pass"   # the first login did not change
   GROK_AUTH_PATH="$T/auth.json" grok models           # A3 passes: a list of models
   grok models                                         # A4 passes: a list of models
   ```

3. Test the two commands that a thread runs:

   ```bash
   GROK_AUTH_PATH="$T/absent.json" grok --single "Reply with the one word ok"   # A5 passes: a not-authenticated error
   GROK_AUTH_PATH="$T/auth.json"  grok --single "Reply with the one word ok"    # A6 passes: the reply
   acp() { printf '%s\n' \
     '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{"fs":{"readTextFile":false,"writeTextFile":false}},"clientInfo":{"name":"dispatch","title":"Dispatch","version":"2.0.0"}}}' \
     '{"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":"'"$T"'","mcpServers":[]}}'; sleep 10; }
   acp | GROK_AUTH_PATH="$T/absent.json" grok agent --always-approve stdio   # A7 passes: id 1 or id 2 answers an authentication error
   acp | GROK_AUTH_PATH="$T/auth.json"  grok agent --always-approve stdio    # A8 passes: the answer to id 2 has a "sessionId"
   ```

   If A7 answers a `sessionId` (Grok checks the login at the first prompt only), send a third
   line after the answer to id 2:
   `{"jsonrpc":"2.0","id":3,"method":"session/prompt","params":{"sessionId":"<the id>","prompt":[{"type":"text","text":"Reply with the one word ok"}]}}`.
   A7 then passes when id 3 ends with an authentication error, and A8 when id 3 gives a reply.

4. Record the key names of the login file, never a value:
   `jq -r 'paths(scalars) | map(tostring) | join(".")' "$T/auth.json"`. If a key holds an email,
   Dispatch can show it (a later change).
5. The result. A1 to A8 pass: the accounts work as built. If A1 or A2 fails, or A7 and A8 show
   that `grok agent stdio` does not obey the variable, the accounts must use a whole `GROK_HOME`
   for each account (outcome B of the plan
   `docs/superpowers/plans/2026-12-08-grok-antigravity-accounts-and-menu-usage.md`, Task 8). Do
   not use Grok accounts until that change is made.
6. Clean up: `rm -rf "$T"`. The folder holds a login.

Then do the Grok account check in [Checks before a release](#checks-before-a-release).

---

## Antigravity

Google's **Antigravity CLI** (`agy`). Dispatch drives it over its headless stream, so Antigravity
threads always use the chat (Pretty) view.

> **Status: no signed-in turn has run yet.** Install, sign-in screens, the sign-in check and a
> signed-out thread were run against the real `agy` 1.5.18 (2026-11-27). Turns, tools, Stop, resume
> and model switch were tested only against a fake CLI
> (`packages/core/tests/fixtures/fake-agy.cjs`). Do the checks at the end of this section first.

### Install from the app

The setup wizard, the New Thread window and Settings, Agents show **Install Antigravity** when
`agy` is missing. Only the owner can tap it: a thread key, a Chat key and a script with no
credential are refused. Dispatch runs no remote script. It does this itself
(`packages/core/src/setup/agy-install.ts`):

1. Reads `https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/<platform>.json`.
2. Downloads the one file, only from under `https://storage.googleapis.com/antigravity-public/antigravity-cli/`, with no redirect.
3. Checks the SHA-512 from the manifest.
4. On macOS, checks that Google signed the program (Apple team `EQHXZ8M8AV`).
5. Puts it at `~/.dispatch/tools/bin/agy`. No shell profile changes.

Dispatch starts `agy` by its full path: `~/.dispatch/tools/bin/agy`, else `~/.local/bin/agy`, else
the one on `PATH` (`packages/core/src/setup/agy-path.ts`). It needs no `PATH` line.

Google's install page lists `--skip-path` and `--skip-aliases` for the install scripts, but the
`install.sh` served on 2026-11-27 refuses them (`Unknown parameter`). Dispatch runs neither that
script nor `agy install`, so it edits no shell file. Running `agy` itself creates `~/.gemini`.

Linux has no signature check: the checksum and the fixed addresses are the checks there. A box with
privilege separation refuses the install.

For a person at a terminal, Google's own installer is
`curl -fsSL https://antigravity.google/cli/install.sh | bash`. It installs `~/.local/bin/agy` and
adds a `PATH` line to `.zshrc`, `.zprofile` and `.bashrc`.

### Sign in from the app

Tap **Sign in with Google**, open the link, allow access, and paste the code (or the address of the
page you land on). Dispatch runs `agy acp --login` over pipes for this
(`packages/core/src/auth/agy-login.ts`) and never reads a token. This covers a personal Google
login. For Gemini Enterprise or an API key, set it up with `agy` itself.

**Verify:**

```bash
agy --version
agy models        # one line per model: slug and label
```

Docs: <https://antigravity.google/docs/cli/headless/>

### More than one Google account

> **Status: built, not yet tested with a second login.** The code and its tests use a fake CLI and
> fake home folders. No real `agy` ran with a second Google account (not tested with a real CLI).
> The design assumes the result "K" of the
> [test with a second login](#test-with-a-second-google-login). Do that test before you depend on
> it.

- **Add an account.** In the New Thread window, pick Antigravity, open **Account** and pick
  **Add account…**. Type a name and tap **Add and sign in**. The Google sign-in of
  [Sign in from the app](#sign-in-from-the-app) then shows in the window, for the new account. Or,
  in **Settings › Accounts**, tap **Add account** on the Antigravity group.
- **Where the login is.** Antigravity has no variable for its own folder. So each added account
  has a folder, `~/.dispatch/agy-accounts/<id>`, that stands in for the home folder: a thread, the
  sign-in and the usage read of the account start with `HOME` set to it. Dispatch makes the folder
  again at each start:
  - Each entry of your home folder is a link, except `.gemini` and `Library`.
  - `Library` is a real folder. Each entry of your `Library` is a link, except `Keychains`. So the
    account does not find the keychain item of the first Google login (service `gemini`, account
    `antigravity`). `Library/Preferences` is a real folder of links too, without
    `com.apple.security.plist`: that file can list keychains by their full path.
  - `.gemini` is a real folder, and it is EMPTY. The files of `.gemini` that hold or mark a login are
    not known yet, so no file of your `.gemini` is linked. A list of login files
    (`AGY_LOGIN_FILES` in `packages/core/src/providers/agy-account-home.ts`) is the one change that
    links the rest of `.gemini`.
- **The first login does not change.** Dispatch writes nothing into your `~/.gemini`, your
  `Library` or your keychain.
- **The keychain cost.** Threads on this account cannot read your macOS keychain. A tool that keeps
  its login there (gh, git over HTTPS with the keychain helper) is signed out in them. SSH keys and
  files work. The account's page in Settings says this too.
- **What the account does not share (this release).** Because its `.gemini` is empty, an added
  account does not get your global Antigravity rules, MCP servers or conversations. Dispatch's own
  rules and MCP servers still reach each thread (they are in the thread folder).
- **A change of account starts a new conversation.** It is not known that a conversation of one
  Google account continues under another (test C1 below), so **Switch account…** on an Antigravity
  thread drops the conversation id, as a change of Codex account does.
- **Files that threads write in the account's home folder.** A thread on the account has `HOME` set
  to the account folder. A file that it writes at `~/report.md` is in the account folder only. A tool
  that rewrites `~/.zshrc` with a temp file and a rename puts a real file in place of the link: your
  own `~/.zshrc` does not change. **Remove account** does not delete these files. Before it deletes
  the account folder, it moves each real file or folder at the top of the account folder (not
  `.gemini`, not `Library`) and each real file below `Library` (not below `Library/Keychains`) to
  `~/.dispatch/removed-accounts/agy-<id>-<YYYYMMDD-HHMMSS>/`, with the same relative paths. The
  confirm and the result in **Settings › Accounts** tell you this. The file browser does not show
  this folder (it can hold a copy of a dotfile). If a file cannot be moved, Dispatch removes the
  account and leaves its folder on the disk.
- **Privilege separation.** On a box with privilege separation, no Antigravity account can be added:
  the daemon does not write links below a folder that the agent user controls.
- **Usage.** Dispatch reads `agy usage --json` for each account: see
  [usage-limit-coverage.md](usage-limit-coverage.md#antigravity).

### Test with a second Google login

Do this test one time, in your own terminal, with a second Google account. It needs a real `agy`
and one restart of the Mac. The test folder is under your home folder, not a temp folder, because
it must survive the restart.

1. Build the test folder:

   ```bash
   D="$HOME/.dispatch-agy-test"; F="$D/acct"; mkdir -p "$F/Library" "$F/.gemini"; chmod 700 "$D"
   agy --version
   agy usage --json > "$D/first-before.json"        # the first account
   for e in "$HOME"/* "$HOME"/.[!.]*; do n="$(basename "$e")"; case "$n" in .gemini|Library|.dispatch-agy-test) ;; *) ln -s "$e" "$F/$n";; esac; done
   for e in "$HOME/Library"/*; do n="$(basename "$e")"; [ "$n" = Keychains ] || ln -s "$e" "$F/Library/$n"; done
   ls -la "$HOME/.gemini" > "$D/gemini-before.txt"  # names, sizes and times only
   HOME="$F" agy usage --json                       # expected: "Please sign in to view account usage."
   ```

2. Sign in to the SECOND account in the folder: `HOME="$F" agy acp --login`. Open the link, pick the
   second Google account and paste the code. If macOS shows a keychain window, write down its text.
   Then record where the login went:

   ```bash
   find "$F/.gemini" -type f | sed "s|$F/.gemini/||"            # L1: the login files (names only)
   ls -A "$F/Library/Keychains" 2>/dev/null                     # L2: a keychain that the sign-in made, if any
   ls -la "$HOME/.gemini" | diff - "$D/gemini-before.txt"       # L3: expected no change in the real .gemini
   ```

3. The four pass conditions:

   ```bash
   agy usage --json           > "$D/first-after.json"    # P1
   HOME="$F" agy usage --json > "$D/second.json"         # P2
   ```

   - **P1** passes when `first-after.json` has `"status":"SUCCESS"` and the same `reset_time`
     values as `first-before.json`.
   - **P2** passes when `second.json` has `"status":"SUCCESS"` and a `reset_time` or a
     `remaining_fraction` that is not the first account's.
   - **P3** passes when each of these two, run at the same time in two terminals, prints a `result`
     line with no error:

     ```bash
     { printf '%s\n' '{"event":"user","message":{"content":"Count from 1 to 20, one number on each line."}}'; sleep 90; } | agy --input-format stream-json --output-format stream-json
     { printf '%s\n' '{"event":"user","message":{"content":"Count from 1 to 20, one number on each line."}}'; sleep 90; } | HOME="$F" agy --input-format stream-json --output-format stream-json
     ```

   - **P4** passes when, after a restart of the Mac, P1 and P2 pass again with no new sign-in.

4. Look for a way with no keychain cost (only when P1 to P4 pass and L1 lists a file):

   ```bash
   ln -s "$HOME/Library/Keychains" "$F/Library/Keychains" 2>/dev/null || echo "L2 made a real Keychains folder: N1 and N2 fail"
   HOME="$F" agy usage --json      # N1 passes: this still reports the SECOND account
   agy usage --json                # N2 passes: this still reports the FIRST account
   for e in "$HOME/.gemini"/* "$HOME/.gemini"/.[!.]*; do n="$(basename "$e")"; [ -e "$e" ] && [ ! -e "$F/.gemini/$n" ] && ln -s "$e" "$F/.gemini/$n"; done
   HOME="$F" agy usage --json      # S1 passes: with the rest of the real .gemini linked, this still reports the SECOND account
   ```

5. Test a conversation across accounts. Take the conversation id from the `init` line of the first
   P3 run. Run the second P3 command with `--conversation <id>` added and the content
   `What was the last number?`. **C1** passes when the answer is 20.
6. The result:

   | Result | When | What to change |
   | --- | --- | --- |
   | **N** (no keychain cost) | P1 to P4, S1, N1 and N2 pass | `AGY_LINK_KEYCHAINS = true`; `AGY_LOGIN_FILES` = the L1 list |
   | **K** (keychain cost, as built) | P1 to P4 and S1 pass; N1 or N2 fails | `AGY_LOGIN_FILES` = the L1 list |
   | **API** | P1, P2, P3, P4 or S1 fails | Added Google accounts cannot work. Antigravity accounts must use API keys (Task 15 of the plan). Do not use them until then. |

   When C1 passes, set `resumeSurvivesSwitch: true` on the `agy` row of
   `packages/core/src/providers/account-providers.ts`. If P1 failed, sign the first account in
   again with `agy acp --login`.
7. Clean up: `rm -rf "$HOME/.dispatch-agy-test"`. The folder holds a login.

Then do the Antigravity account check in [Checks before a release](#checks-before-a-release).

### Not used yet: `agy acp`

The program also has an Agent Client Protocol server (`agy acp`), which the public documents do
not list. Its handshake reports session resume, image input, a system prompt, and sign-in methods.
Grok and OpenCode already run on this protocol in Dispatch, so a later change can move Antigravity
to it and get approval requests and a real Stop. It needs a signed-in session to confirm.

### What Dispatch runs

```bash
agy --input-format stream-json --output-format stream-json --add-dir <thread folder> \
  [--dangerously-skip-permissions] [--model <slug>] [--conversation <id>]
```

One process takes many turns. The thread folder (`<data dir>/hooks/antigravity-homes/<thread id>`)
holds `AGENTS.md` (the system prompt), `.agents/rules/dispatch-N.md` (the rest of a long prompt,
with `trigger: always_on`) and `.agents/mcp_config.json` (Dispatch's MCP servers). The CLI reads at
most 24,000 bytes of one rule file, and a Hand off replay alone is about 64 KB, so a long prompt
goes into more than one file.
Dispatch writes nothing into `~/.gemini` or into the project. Your own global Antigravity rules,
MCP servers and allow rules still apply.

### What it does not have

| Not available | What Dispatch does |
| --- | --- |
| A terminal (CLI) view | Not built. The thread has the chat view only. |
| Approval requests in headless mode | An autonomous thread runs with `--dangerously-skip-permissions`. A supervised or smart thread runs without it: the CLI refuses a tool that needs approval, and the thread says so. |
| An interrupt message | Stop ends the process. The next message resumes with `--conversation`. |
| A model switch message | The next process runs the new model, in the same conversation. |
| Image input | The model gets a line that says an image was attached. |
| Effort control, compact, branch | Not offered. Pick the effort in the model slug. |
| Coordinator, business profile, scheduled runs | Not offered. |
| Cost and usage limits | Token counts only. Dispatch has no Gemini price table and no limit detection. The weekly usage figure comes from `agy usage --json` (see [usage-limit-coverage.md](usage-limit-coverage.md#antigravity)). |
| Context window size | The context percent uses Dispatch's default window for an unknown model. |

Models in the New Thread list are fixed slugs from the documents. Google adds and removes models
often. `agy models` is the real list.

### Checks before a release

`agy --help` of 1.5.18 shows every flag that Dispatch passes. Run these on a signed-in machine:

1. The sign-in from the app ends with "Signed in".
2. A new thread answers. A second message in the same thread answers.
3. The thread can call a Dispatch peer tool (`list_threads`). This proves two things the documents
   do not say: the MCP file in the `--add-dir` folder loads, and the MCP server inherits
   `DISPATCH_AUTH` from the CLI's environment.
4. The thread follows its system prompt (ask it for its own thread id). Then hand off a long
   thread to Antigravity and ask about its newest message: this proves the rule files load.
5. Stop during a turn, then send a message. The conversation continues.
6. Restart the daemon, then send a message. The conversation continues.
7. `agy models` signed in lists the models. Signed out it was checked: it says "Please sign in",
   exits 1 and opens no browser.
8. The token counts of the second turn are those of one turn, not of the whole thread.

Accounts (release 4.22.0). These need a second account. Do them on a test daemon (a fake `HOME`
and its own port, as `.claude/skills/verify/SKILL.md` says), with `grok` or `agy` on its `PATH`:

9. **A Grok account** (after the [test with a second Grok login](#test-with-a-second-grok-login)):
   1. `shasum -a 256 "$HOME/.grok/auth.json"` (the real home). Keep the value.
   2. New Thread, Grok, **Account**, **Add account…**, type a name, **Add and sign in**. Sign in to
      the second account in the thread.
   3. The Account menu lists the account. Start a Grok thread on it and send a message. Expected: a
      reply.
   4. Thread menu, **Switch account…**, pick the CLI login. Expected under the fake `HOME`: the
      thread restarts and shows the signed-out card. Switch back. Expected: the thread continues its
      conversation.
   5. Run the hash of step 1 again. Expected: the same value.
10. **An Antigravity account** (after the
    [test with a second Google login](#test-with-a-second-google-login)): add an account and sign in
    to the second Google account. Start an Antigravity thread on it and send a message. Expected: a
    reply. In your own terminal, `agy usage --json`. Expected: the first account. Switch a running
    thread to the other account and back. Expected: the conversation continues, or starts new when
    C1 failed (as built: it starts new).
11. **The usage of an Antigravity account.** Open the New Thread window and pick Antigravity. Within
    a minute each signed-in account shows `wk N%` in the Account menu, and the Usage sheet shows
    the same figure.
