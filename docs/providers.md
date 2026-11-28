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
- **Authenticated in your terminal but not in Dispatch** — make sure the daemon runs as the
  **same user** you authenticated as (the launchd agent installed by `dispatch install` runs
  as you). Re-run the login if needed, then `dispatch restart`.
- **Switching accounts / re-auth** — just re-run `claude` or `codex` in a normal terminal and
  sign in again; Dispatch picks up the refreshed credentials on the next spawned thread.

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
| Cost and usage limits | Token counts only. Dispatch has no Gemini price table and no limit detection. |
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
