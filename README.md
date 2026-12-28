# Dispatch

Run and watch your coding agents (Claude Code, Codex, Grok, OpenCode and Antigravity) from any
browser or phone.

Dispatch is a small daemon that runs on your Mac (or on Windows, inside WSL2). It starts your agent
CLIs as long-lived threads, grouped by project, and serves a web app at `http://localhost:3456`. You
can drive the same threads from your laptop or your phone, install the app as a PWA, and get push
alerts when a thread needs you. Chat, a single conversation that never ends, starts and follows
threads for you across all your projects.

Agents run with your full user rights. Claude Code runs in its auto mode: routine work runs, and a risky
action waits for your approval or is blocked. The other harnesses run with approval prompts off, so they
can work unattended.
Read [docs/security.md](docs/security.md) before you expose Dispatch beyond your own computer.

> **Setting this up with an AI agent?** Point it at [`AGENTS.md`](AGENTS.md). It has idempotent
> setup steps written for a coding agent.

## Contents

- [Features](#features)
- [Requirements](#requirements)
- [Install](#install)
- [First run](#first-run)
- [Use it from your phone or another computer](#use-it-from-your-phone-or-another-computer)
- [Projects and threads](#projects-and-threads)
- [Harnesses](#harnesses)
- [Chat](#chat)
- [Talk (voice)](#talk-voice)
- [Inbox](#inbox)
- [Share a thread](#share-a-thread)
- [Automations and the Control Plane](#automations-and-the-control-plane)
- [Analytics and usage](#analytics-and-usage)
- [Plugins and composer favorites](#plugins-and-composer-favorites)
- [Integrations and secrets](#integrations-and-secrets)
- [Settings](#settings)
- [The `dispatch` command](#the-dispatch-command)
- [Updating](#updating)
- [Troubleshooting](#troubleshooting)
- [Where things live](#where-things-live)
- [How it works](#how-it-works)
- [Documentation](#documentation)
- [License](#license)

## Features

- **Projects and threads.** A project is a folder. Each thread in it is an agent CLI or a plain
  terminal. Threads keep running when you close the browser.
- **Five harnesses.** Claude Code, Codex, Grok, OpenCode (OpenRouter models) and Antigravity
  (Google's `agy`, Gemini models), plus a plain Terminal.
- **Two views of a thread.** **Pretty** is a chat view with folded tool calls. **CLI** is the
  agent's own terminal, with xterm.js, scrollback and soft keys on a phone.
- **Hand off and Branch.** Move a thread's recent context to another harness, or fork a
  conversation into a new thread.
- **Chat.** One conversation across all projects. It remembers, starts threads, and reports back.
  It runs on Claude Code or on Codex.
- **Talk.** Talk by voice to Chat or to any thread. It looks things up, read only, and makes a
  risky change only after you say yes aloud.
- **Inbox.** Threads send you links, commands, files, images and tables. Filter by unread and mark
  all as read.
- **Live sharing.** Share one thread by a link and a PIN through lookwith.me, end-to-end encrypted.
  No setup.
- **Automations.** Scheduled agent runs for each project, with one list for all projects.
- **Control Plane.** A coordinator for each project that plans work, starts workers, and asks you
  only for decisions.
- **Analytics and usage limits.** Tokens, cost, work time and streaks, from your own machine, plus
  usage rings for your Claude and Codex plans.
- **Plugins.** A folder under `~/.dispatch/plugins` adds screens, settings, menu items, composer
  buttons and model tools. It reloads when you save.
- **Integrations.** MCP servers that you add once reach every thread, Chat and Talk.
- **Files.** Browse the project, see git changes, view and edit files, and render Markdown.
- **Dictation.** Speak into any composer, with the speech-to-text provider that you pick.
- **Phone first.** A phone layout, an installable PWA, and push alerts.

## Requirements

- **macOS**. The daemon installs as a `launchd` agent. Or **Windows 10/11 with WSL2**: run
  [`scripts/install-windows.ps1`](scripts/install-windows.ps1) from PowerShell (see
  [docs/wsl2-bring-up.md](docs/wsl2-bring-up.md)). Native Linux runs only in the foreground
  (`./bin/dispatch run`).
- **Node.js 22.13 or newer** and **pnpm 11 or newer**. Install pnpm with `npm i -g pnpm` or
  `corepack enable`.
- **git**.
- **At least one agent CLI**, installed and signed in as the same user that runs the daemon. See
  [Harnesses](#harnesses). Chat needs a Claude Code login (its memory summaries run on Claude Haiku).

## Install

### One command

```bash
curl -fsSL https://raw.githubusercontent.com/davidwebber10/dispatch/main/scripts/install.sh | sh
```

The script checks git, Node and pnpm, clones Dispatch to `~/.dispatch/app`, builds it, installs the
bundled tools, starts the daemon, and opens `http://localhost:3456`. It also links `dispatch` into
`/usr/local/bin` or `~/.local/bin` when one of them is writable.

### From a clone

```bash
git clone https://github.com/davidwebber10/dispatch.git
cd dispatch
./scripts/install.sh            # add --check to check the requirements only
./bin/dispatch status
```

`./scripts/install.sh` is safe to run again. A fresh clone has no built CLI, so run the installer
before `./bin/dispatch build`.

### Is `dispatch` on your PATH?

The installer links `dispatch` only when it can write to `/usr/local/bin` or `~/.local/bin`. If
your shell says `command not found`, run `./bin/dispatch` from the Dispatch folder (the clone, or
`~/.dispatch/app`). This README writes `./bin/dispatch`. To add the link yourself:

```bash
ln -s "$PWD/bin/dispatch" /usr/local/bin/dispatch
```

### Check that it runs

```bash
./bin/dispatch status
```

Look for `loaded yes` and `HTTP: reachable at http://localhost:3456`. If you do not see them, run
`./bin/dispatch logs` and read the end of `dispatch.err.log`.

Full guide, with expected output: [docs/setup.md](docs/setup.md).

## First run

1. Open `http://localhost:3456` on the computer that runs Dispatch. This browser needs no sign-in.
2. The **Set up Dispatch** wizard opens. It has three steps:
   - **Agents** shows which CLIs are installed and signed in, with an Install button for a missing
     one. Select **Re-check** after you sign in.
   - **Mobile** shows your Tailscale address and a QR code.
   - **Secrets** connects Doppler. You can skip it.
3. To open the wizard again, go to **Settings → About & updates**.

### Sign in each harness

Dispatch does not sign in Claude Code or Codex for you. Sign in once in your own terminal, as the
same user that runs the daemon:

| Harness | Install | Sign in |
|---|---|---|
| Claude Code | `npm install -g @anthropic-ai/claude-code` | Run `claude` once |
| Codex | `npm install -g @openai/codex` or `brew install codex` | Run `codex` once |
| Grok | `curl -fsSL https://x.ai/cli/install.sh \| bash` | `grok login` (the sign-in link shows in the app) |
| OpenCode | The **Install** button in the app | An OpenRouter key: `opencode auth login`, or a Doppler secret |
| Antigravity | The **Install** button in the app | **Sign in with Google** in the app |

If you install a CLI after the daemon started, run `./bin/dispatch restart` so the daemon reads your
`PATH` again. Details for each harness: [docs/providers.md](docs/providers.md).

## Use it from your phone or another computer

Dispatch answers this computer and your own Tailscale devices with no sign-in. Every other device
signs in once per browser:

- **A code (best for a phone).** On a signed-in browser, open **Settings → Devices & access** and
  select **Make a code**. Scan the QR code with the phone.
- **The access token.** Run `./bin/dispatch access` in your own terminal (it refuses inside a
  thread). Paste the token on the other device. `./bin/dispatch access rotate` signs out every
  device.

Ways to reach the daemon:

| Option | What you get | Guide |
|---|---|---|
| Tailscale | Private access from your own devices | [docs/setup.md](docs/setup.md#6-optional-reach-it-from-your-phone-or-another-computer) |
| Cloudflare Tunnel + Access | A public `https://` name behind a Cloudflare sign-in | [docs/cloudflare.md](docs/cloudflare.md) |

**Push alerts and the installed app need HTTPS.** A plain `http://` address gives no service worker.
On Tailscale, run `tailscale serve --bg 3456` and open `https://MACHINE.TAILNET.ts.net`.

**Install the app (PWA).**

- iPhone (Safari): Share → **Add to Home Screen**.
- macOS (Chrome, Edge, Arc, Brave): the install icon in the address bar.
- macOS (Safari): File → **Add to Dock**.

Who gets in, thread keys, and `dispatch api` for scripts: [docs/network-access.md](docs/network-access.md).

**One daemon per person.** Dispatch has no user accounts. The access token gives a shell on your
computer as you. Do not share a daemon or its token.

## Projects and threads

- **Projects.** The left column switches between **Projects**, **Threads** and **Automations**.
  Sort projects by Most recent, Alphabetical or Custom (drag to reorder, also on a phone).
- **New thread.** Pick a harness, a model and a mode (Pretty or CLI). A harness whose CLI is
  missing shows an Install card.
- **Pretty and CLI.** Pretty is the chat view. A run of tool calls folds into one row ("12 steps ·
  4 read · 2 edited"). Tap it to open the calls. **Settings → Appearance → Tool calls** sets the
  default (Hidden or Shown). Each thread has an **Expand tool calls** / **Hide tool calls** toggle.
  CLI is the agent's own terminal. Claude Code starts on Pretty and can switch. Codex has both.
  Grok, OpenCode and Antigravity are Pretty only.
- **The thread menu** (right-click a thread in the left column or its tab at the top):
  - **Rename**, **Branch** (fork the conversation into a new thread), **Hand off**, **Account**
    and **Alerts**.
  - **Thread details**, **Share…**, **Download thread** (Markdown), **Copy thread ID**,
    **Reload thread** and **Reset status**.
  - **Archive thread**.
- **Hand off.** Start a new thread on another harness, in the same folder, with a record of the
  latest messages and tool calls of the first thread (about 16,000 tokens). Dispatch writes the
  record from its own journal, so a hand off works when the first harness is at its usage limit. The
  new thread waits for your first message.
- **Move a thread** to another project. It then works in the new project's folder.
- **The right column** has **Details**, **Files** (with git changes) and plugin tabs such as Inbox.
- **Threads talk to each other.** A thread can list, read and message threads in any project
  (`list_threads`, `read_thread`, `message_thread`). A message from another thread or from Chat
  carries a line that names the sender.
- **The command palette** opens with ⌘K (Ctrl+K).

## Harnesses

| Harness | CLI | Views | Notes |
|---|---|---|---|
| Claude Code | `claude` | Pretty, CLI | Default model choices: Default, Fable, Opus, Sonnet, Haiku |
| Codex | `codex` | CLI, Pretty | The model menus read the model list of your installed Codex CLI |
| Grok | `grok` | Pretty | xAI's Grok Build CLI, over ACP |
| OpenCode | `opencode` | Pretty | OpenRouter models. Edit the model list in **Settings → Agents** |
| Antigravity | `agy` | Pretty | Google's CLI with Gemini models. Runs tools without asking. Token counts only, no cost |
| Terminal | your shell | CLI | A plain shell |

Gemini models run through the Antigravity harness. There is no separate Gemini harness.

Multiple accounts: add more Claude or Codex logins in **Settings → Accounts**, and pick one per
thread from the thread menu (**Account**).

## Chat

**Chat** (the second icon in the left rail) is one conversation that never ends. You do not open
threads or pick a project. You talk, and Chat does the work itself, or starts threads in the right
project and reports back when they finish.

- **It remembers.** Older messages are summarized into short lines that Chat can open again. Search
  the memory from the search in the Chat header.
- **All projects.** Chat knows your projects and their open items. Point it at one project with the
  button next to the attach button, or let it work out the project from what you say.
- **Threads.** The Threads pill lists the threads that Chat started and how many run. They archive
  themselves after 12 idle hours, unless one waits for your answer. Chat can message any thread, in
  any project.
- **Claude or Codex.** Pick the harness and model in Chat's model card. Claude is the default. The
  memory summaries always run on Claude Haiku, so Chat needs a Claude Code login in both cases. The
  Gmail, Drive and Calendar connectors are not available to Chat on Codex.
- **Its own account.** Pick the Claude account that Chat uses in the Chat menu.
- **Fast mode** (off by default) is in **Settings → Chat**. On Claude it works only on Opus 5.5 and
  Fable 5.2, costs about 2x, and bills to extra usage credits. On Codex it asks for the priority
  tier.
- **Sign in pill.** When a login that Chat uses is signed out, a Sign in pill shows above the
  composer.
- **Stop** ends a reply that runs too long. What Chat already wrote stays.

Chat works in `~/.dispatch/chat` and loads your normal Claude Code MCP servers and skills.

## Talk (voice)

The **Talk** button sits beside the microphone in the composer of Chat and of every thread, Pretty
and CLI. One voice engine serves all of them. A bar shows who you talk to ("Talking to: <thread>"),
and Talk follows you when you open another thread.

- **With Chat**, Talk asks questions, gives its opinion and proposes a plan. It looks things up by
  itself, read only: Chat's memory, threads, files, and the read-only tools of your integrations.
  To change anything, Talk writes a brief, and Chat starts the work only after you say yes aloud.
- **With a thread**, Talk says your instruction back in a few words, then sends your own words. Say
  "no", "wait" or "stop" to drop it. A risky step (push, merge, release, delete, send, stop the
  thread) needs a read-back and a spoken yes. At the end of a turn, the voice tells you what the
  agent did. Talk answers question cards by voice ("the second one").
- **Echo.** Talk ignores its own voice when the microphone picks it up, so its own words never count
  as your yes. Speak over it to stop it.
- Talk can send links, pictures and tables to your Inbox, with a purple Voice tag. Every line of
  the talk goes into Chat's conversation or into a Pretty thread.

**Providers.** Pick one in **Settings → Voice**, with a voice for each:

| Provider | Keys | Status |
|---|---|---|
| OpenAI Realtime (default) | OpenAI | Tested live |
| GPT-Live | OpenAI | Tested live with Chat |
| Cartesia Sonic | Cartesia, plus OpenAI or Deepgram for speech-to-text | **Untested** with a real key |
| ElevenLabs Flash | ElevenLabs, plus OpenAI or Deepgram | **Untested** with a real key |
| Deepgram Aura | Deepgram, plus OpenAI or Deepgram | **Untested** with a real key |

**Keys.** Connect Doppler in **Settings → Secrets**, then pick the secret that holds each key in
**Settings → Voice**. Dispatch saves the name of the secret, never its value. A provider without a
key shows **Add a key**. Voice costs real money: use keys with a monthly limit. Talk also needs
HTTPS and a microphone. If something is missing, a tap on Talk says what to fix.

Details: [docs/voice-mode.md](docs/voice-mode.md).

## Inbox

The Inbox is a bundled plugin, on by default. A thread uses its `preview` tool to hand you a
command to run, a link, a file, an image, a table or text to copy.

- Open it from the Inbox item in the desktop rail, the project's Inbox sheet, or the thread's Inbox
  tab.
- **Rows** or **Cards** view. Search is behind the magnifying glass.
- **Filters**: Project, Thread, and **Unread** or **All**. The Inbox keeps your choice.
- **Mark all N as read** marks the unread items in the current view. **Undo** shows for 10
  seconds.
- An item is marked read only when you tap it.
- **Send Secret** sends a thread an API key by a short ID. The thread writes it to a project file or
  to Doppler. The daemon keeps the value, not the plugin's storage.
- **Auto-delete** in **Settings → Plugins → Inbox** deletes read items (and, if you choose, unread
  items) after 7 to 90 days. It is off by default.

Turn the Inbox off in **Settings → Plugins**. Threads then lose the tool at their next start.

## Share a thread

Open the thread menu and select **Share…**. The other person opens the link, types the PIN, and sees
the thread live: messages as they stream, tool calls and cursors.

- **lookwith.me is built in** (since 4.20.1). Sharing needs no Cloudflare account, no domain and no
  secret.
- **End-to-end encrypted.** The key is only in the link, after `#`. The relay passes ciphertext.
- **View** or **Interact.** In Interact mode a viewer can send messages. Only a Claude Code thread
  can be Interact.
- **Approval** for viewer messages: **Ask**, **Filter** (a small model checks each message; the
  default) or **Allow**. A tool gate blocks every tool that you did not allow.
- **Options:** history, an end time, images from viewers, and an Inbox tab and a Files tab for the
  viewers. Known secret values are masked.
- **Limits per install:** 3 live shares and 10 viewers a share. A View only link ends within 24
  hours, an Interact link within 8 hours. The relay has a daily budget. **Settings → Sharing** shows
  the state for today.
- **End link** in the thread stops the share at once.

**Advanced: your own relay.** To use a relay on your own domain, deploy it with
`./bin/dispatch share-server deploy --domain share.example.com` and select **Use my own server** in
**Settings → Sharing → Advanced**. `DISPATCH_SHARE_HOSTED=0` in the daemon's environment turns the
built-in relay off.

Details, security model and limits: [docs/sharing.md](docs/sharing.md).

## Automations and the Control Plane

- **Automations** are scheduled agent runs for a project. Triggers: Manual, Interval, Daily, Weekly,
  Cron. **Automations** in the left column lists every automation of every project, with search and
  filters (project, status, trigger, harness, model, last run). **+** makes a new one.
- **Roles** are recurring work defined in files under `~/.dispatch/roles/<name>/`. Each run is a
  fresh agent that reads the role's notes. Turn one on with `./bin/dispatch roles enable <name>`.
  See [docs/roles.md](docs/roles.md).
- **The Control Plane** is a coordinator for each project. It plans work, starts worker threads,
  and asks you only for decisions.

## Analytics and usage

- **Analytics** (in the left rail) has three views: **Overview** (agent work hours, streaks, busiest
  hours, how long agents wait for you), **Usage** (cost, tokens and work time, split by harness,
  model, project or surface) and **Threads** (cost and turns of each thread).
- The data comes from your own machine. Days follow the time zone of the computer that runs
  Dispatch.
- **Usage rings** show your Claude and Codex plan limits. **Settings → Usage limits** sets the
  warnings.

## Plugins and composer favorites

A plugin is a folder under `~/.dispatch/plugins/<id>/`. It can add screens, settings sections,
thread-menu items, right-column tabs, composer buttons, command palette rows, model instructions and
MCP tools, a background worker, and themes. Save a file and the app reloads the plugin.

- **Settings → Plugins** enables, disables and reloads plugins. **Safe mode** (or `?safe` on the
  address) loads no plugin.
- **Bundled plugins:** Inbox (on by default) and Coach (off by default).
- **Marketplaces** are git repositories. Add one in **Settings → Plugins**, then browse and install.
  Publish with `./bin/dispatch plugin publish <folder> --to <marketplace>`.
- **Composer favorites** puts your own buttons above every composer. A tap sends a message, adds it,
  or replaces what you typed. Copy
  [`docs/plugins/examples/composer-favorites`](docs/plugins/examples/composer-favorites) into
  `~/.dispatch/plugins/`, then edit the list on its own screen (the star in the desktop rail, or
  **Plugins** on a phone).
- **Skills** (**Settings → Skills**) are texts that every thread gets.

Details: [docs/plugins.md](docs/plugins.md). Examples: [docs/plugins/examples](docs/plugins/examples).

## Integrations and secrets

- **Settings → Integrations** holds MCP servers that every thread, Chat and Talk get, for every
  harness. A **Remote** integration is a URL. Dispatch runs one shared copy for all threads. A
  remote integration can sign in with OAuth from its page, for example Google's Gmail, Drive, Docs,
  Sheets, Calendar and Chat servers. A **Local command** runs one copy per thread. See
  [docs/integrations.md](docs/integrations.md).
- **Settings → Secrets** connects one Doppler project and config. Threads get the Doppler tools, and
  an integration can name a secret as `${NAME}`. You choose which threads get `DOPPLER_TOKEN`. See
  [docs/secrets.md](docs/secrets.md).

## Settings

| Section | What it holds |
|---|---|
| Appearance | Theme, accent, text, density, the tool-call default, and (on a phone) **Close keyboard after sending** |
| Notifications | Push alerts on this device, and which ones |
| Dictation | The speech-to-text provider (Groq, OpenAI, Deepgram, ElevenLabs, AssemblyAI), the model and the key |
| Voice | The secret that holds the OpenAI key for Talk |
| Agents | Defaults for each harness, the OpenCode models and key |
| Chat | Fast mode |
| Accounts | Signed-in Claude and Codex accounts |
| Usage limits | Warnings and current use |
| Integrations | MCP servers for your agents |
| Secrets | Doppler |
| Tools | CLI tools and sign-ins |
| Devices & access | Sign in a phone, your devices |
| Servers | Other Dispatch machines for the server switcher |
| Sharing | The relay (lookwith.me, or your own under Advanced) |
| Plugins | Plugins, marketplaces, safe mode |
| Skills | Texts that every thread gets |
| About & updates | Version, **Check now**, **Update now**, the setup wizard, usage statistics |

**Usage statistics.** Dispatch sends a small anonymous report (counts only, and a random install ID)
about every 6 hours. Turn it off in **Settings → About & updates**.

**Another port.** `PORT=4000 ./bin/dispatch install` writes the port into the service. Every later
command reads `PORT` too, so run `PORT=4000 ./bin/dispatch status`.

**Only this computer.** `DISPATCH_BIND=127.0.0.1 ./bin/dispatch install` makes the daemon listen on
loopback only. `tailscale serve` and a Cloudflare tunnel still work.

## The `dispatch` command

Run these from your Dispatch folder.

| Command | What it does |
|---|---|
| `./bin/dispatch status` | Shows if the daemon is loaded and answers |
| `./bin/dispatch logs` | Prints the last lines of each log. Add `-f` to follow |
| `./bin/dispatch start` / `stop` / `restart` | Starts, stops or restarts the daemon |
| `./bin/dispatch update` | Moves to the newest published release, builds, restarts |
| `./bin/dispatch install` | Writes and loads the launchd service. Safe to run again |
| `./bin/dispatch uninstall` | Removes the service. Keeps `~/.dispatch` |
| `./bin/dispatch run` | Runs Dispatch in the foreground (Ctrl-C stops it) |
| `./bin/dispatch build` | Installs dependencies and builds |
| `./bin/dispatch access` | Prints the access token. Also `rotate`, `allow-host`, `remove-host`, `list-hosts`, `cloudflare` |
| `./bin/dispatch api METHOD PATH` | Calls the daemon's API with your credential |
| `./bin/dispatch doctor THREAD-ID` | Explains why a thread is in its state |
| `./bin/dispatch roles list` / `enable` / `disable` | Manages scheduled roles |
| `./bin/dispatch plugin publish` / `list` | Publishes a plugin to a marketplace, or lists plugins |
| `./bin/dispatch skill list` | Lists skills |
| `./bin/dispatch tools` | Manages the bundled CLI tools |
| `./bin/dispatch share-server deploy` / `status` / `rotate` | Your own share relay (advanced) |

`access` and `doctor` refuse to run inside a Dispatch thread. Run them in your own terminal.

## Updating

```bash
./bin/dispatch update
```

`update` moves to the newest **published GitHub release** on `main`, not to the tip of `main`. It
installs dependencies when they changed, builds, installs the bundled tools, and restarts the
daemon. Then reload the app.

The app also tells you when a release is out. **Settings → About & updates** shows the release notes
and has **Update now**. Release notes are in [docs/releases](docs/releases).

## Troubleshooting

Logs are in `~/Library/Logs/dispatch/` (`dispatch.out.log` and `dispatch.err.log`). Read them with
`./bin/dispatch logs`, or follow them with `./bin/dispatch logs -f`.

| Problem | Fix |
|---|---|
| `command not found: dispatch` | Run `./bin/dispatch` from the Dispatch folder, or add the link (see [Install](#install)) |
| `status` shows `loaded no` | Run `./bin/dispatch install` again |
| `HTTP: not responding`, and the log says the port is in use | Find the program with `lsof -iTCP:3456 -sTCP:LISTEN`, or use `PORT=4000 ./bin/dispatch install` |
| `Cannot find module '.../packages/cli/dist/index.js'` | The clone is not built. Run `./scripts/install.sh` |
| `Node 22.13.0 or newer is required` | Switch Node (`fnm use` or `nvm use` reads `.nvmrc`). See [docs/node-version-recovery.md](docs/node-version-recovery.md) |
| `better-sqlite3` or `node-pty` does not load | Run `./bin/dispatch build` with the Node that runs the daemon, then `./bin/dispatch restart` |
| `command not found` for an agent CLI in a thread | Check `command -v claude` in a new terminal, then `./bin/dispatch restart` |
| A CLI works in your terminal but not in Dispatch | Sign in again as the same user that runs the daemon, then `./bin/dispatch restart` |
| No alert bells, or no Install option for the app | The address is plain `http://`. Use HTTPS (`tailscale serve` or Cloudflare) |
| A phone shows the sign-in page | Make a code in **Settings → Devices & access** |
| One thread is stuck | `./bin/dispatch doctor THREAD-ID`, or **Reset status** in the thread menu |
| A plugin breaks the app | Open the app with `?safe` on the address, then fix or disable the plugin in **Settings → Plugins** |

## Where things live

| What | Where |
|---|---|
| Data (database, access token, settings, plugins, roles) | `~/.dispatch` |
| Chat's working folder | `~/.dispatch/chat` |
| Logs | `~/Library/Logs/dispatch/` |
| Shared integration logs | `~/.dispatch/logs/integrations/` |
| The launchd service | `~/Library/LaunchAgents/com.dispatch.server.plist` |
| The app, after the one-command install | `~/.dispatch/app` |

`./bin/dispatch uninstall` keeps `~/.dispatch`. To delete your data too, run `rm -rf ~/.dispatch`.
After the one-command install, this also deletes the app.

## How it works

```
browser / PWA ──> (Tailscale or Cloudflare Tunnel) ──> localhost:3456
                                                            │
                                            ┌───────────────┴───────────────┐
                                            │ Dispatch daemon (Node)        │
                                            │ • Express API + WebSocket     │
                                            │ • PTY and structured sessions │
                                            │ • SQLite (~/.dispatch)        │
                                            │ • serves the web bundle       │
                                            └───────────────┬───────────────┘
                                                            │ spawns
                                      claude / codex / grok / opencode / agy / shell
```

- `packages/core`: the daemon (Express, `ws`, `node-pty`, `better-sqlite3`). It serves the web app
  from the same origin.
- `packages/web`: the React and Vite web app (xterm.js, CodeMirror, Zustand).
- `packages/cli`: the `dispatch` command.
- `packages/plugins`: the bundled plugins. `packages/sdk`: the plugin SDK.
- `services/lookwith`: the share relay (a Cloudflare Worker).

The daemon reads your login shell `PATH` at startup, so threads find `claude`, `codex`, `git` and
the rest when `launchd` starts the daemon.

## Documentation

| Topic | Doc |
|---|---|
| Install and setup | [docs/setup.md](docs/setup.md) |
| Agent CLIs | [docs/providers.md](docs/providers.md) |
| Network access, thread keys, `dispatch api` | [docs/network-access.md](docs/network-access.md) |
| Cloudflare Tunnel + Access | [docs/cloudflare.md](docs/cloudflare.md) |
| Security | [docs/security.md](docs/security.md) |
| Sharing | [docs/sharing.md](docs/sharing.md) |
| Talk (voice) | [docs/voice-mode.md](docs/voice-mode.md) |
| iPhone app | [docs/ios-app.md](docs/ios-app.md) |
| Plugins | [docs/plugins.md](docs/plugins.md) |
| Integrations (MCP) | [docs/integrations.md](docs/integrations.md) |
| Secrets (Doppler) | [docs/secrets.md](docs/secrets.md) |
| Scheduled roles | [docs/roles.md](docs/roles.md) |
| Sign-in links from threads | [docs/browser-auth-relay.md](docs/browser-auth-relay.md) |
| Windows (WSL2) | [docs/wsl2-bring-up.md](docs/wsl2-bring-up.md) |
| Headless API | [docs/headless-api.md](docs/headless-api.md) |
| Releases | [docs/RELEASING.md](docs/RELEASING.md) |

## License

Open source under the [MIT License](LICENSE). © The Dispatch contributors.
