# Hosted boxes (Dispatch inside POLYWOOD OS)

A box is one container per person, provisioned by OS. The OS side of the contract is
`docs/2026-11-11-dispatch-box-contract.md` in the OS repository. This page lists what the box does.
Every behaviour here is off on a local install (no `OS_BASE_URL` / `OS_BOX_TOKEN`), unless a switch
below turns it on.

## Environment

| Variable | Set by | What |
| --- | --- | --- |
| `DISPATCH_BASE_PATH` | provisioner | `/dispatch`. The box serves `/dispatch/`; the exact `/dispatch` is the OS launcher. |
| `DISPATCH_BOX_TOKEN` | provisioner | INBOUND only: checked on every request and WebSocket (a refused socket gets HTTP 401). Never sent anywhere. |
| `OS_BASE_URL`, `OS_BOX_TOKEN` | provisioner | OUTBOUND only: box → OS calls. Their presence is what "hosted" means. Never accepted from a caller. |
| `DISPATCH_ALLOW_SHARED_BOX_TOKEN` | image (for now) | `1`: the daemon starts although the two tokens hold the same value. Without it, one value in both roles stops the start. See "The two tokens". |
| `DISPATCH_OWNER_EMAIL` | provisioner | Sent as `x-dispatch-owner` on every OS call (heartbeat included). `--email` of the Claude login. |
| `DISPATCH_BOX_ID` | provisioner | Logged; the container's `HOSTNAME`. |
| `OS_PUBLIC_URL` | provisioner | Browser-facing OS origin (links shown to the person). |
| `DISPATCH_PROFILE` | provisioner | First profile. OS's `profile` in `/api/dispatch/connections` wins, live. |
| `DISPATCH_CLAUDE_LOGIN` | optional | `cli`: the clean Claude login on a local install too; `token`: keep setup-token even when hosted. |
| `DISPATCH_RESUME_CHATS` | optional | `1`: resume ordinary chat threads after a restart on a local install; `0`: off when hosted. |
| `DISPATCH_IDLE_PROCESS_MINUTES` | provisioner | Minutes of idle time before a thread's process is stopped (the thread goes dormant; the next message resumes it). Unset or `0`: off, as on every local install. See "Idle thread processes". |
| `DISPATCH_MAX_LIVE_PROCESSES` | provisioner | Live thread processes on the host before the least recently used idle one is stopped. Unset or `0`: off. About `floor((memory MB - 1024) / 200)`: `12` for 4 GB. |
| `DISPATCH_MEMORY_GUARD` | provisioner | `1`: the memory guard runs (Linux only). Unset or `0`: off, as on every local install. See "Memory guard". |
| `DISPATCH_MEMORY_LIMIT_MB` | provisioner | The memory the platform gave the box, in MB (`4096`). The guard takes the smallest of this, the cgroup limit and the machine's memory; set it, because a managed platform can report no cgroup limit. |
| `DISPATCH_MEMORY_GUARD_PERCENT` | optional | The share of the limit at which the guard acts (default `85`, accepted `50` to `95`). |
| `DISPATCH_MAX_EXPORT_BYTES` | optional | Largest data export the box saves into a thread's workspace (default 256 MiB). See "Data exports". |
| `DISPATCH_ALLOW_MODEL_GATEWAY` | optional (image) | `1`: `ANTHROPIC_BASE_URL` / `ANTHROPIC_AUTH_TOKEN` / `ANTHROPIC_CUSTOM_HEADERS` and model variables pass through, and the forced-login drop-in is not written. Tests and a later phase only. |

Thread setting: `config.approvals` = `auto` | `ask` | `smart` (default `smart` for a plain chat thread
of a business person, and for every Claude Code thread of anyone else unless **Settings → Agents → Claude
Code → Permissions** says otherwise; [providers.md](providers.md#permissions)). See `packages/core/src/os/approvals.ts`.

## What a hosted box does differently

- **Company tools.** One MCP server per company system with a tool for the person (`acumatica`,
  `data`, `display`, `connections`, …), reaching the daemon's loopback `POST /api/os/mcp/<system>`,
  which renames the tools and adds the box token, owner, thread id and `x-dispatch-systems`
  (docs/integrations.md). The gateway's instructions ride the `data` server only; a Claude Code thread
  gets them whole in its system prompt instead (Claude Code cuts a server's instructions at 4,096
  characters). A system the person
  has not connected yet gets a server too, with its one `connect` tool; when the person connects it,
  a running thread gets the real tools by MCP `list_changed` where its harness allows it (see "Live
  tool changes" below). The `connections` server also has the box's own `refresh` tool.
- **How long one company tool call may take.** The box waits 110 s for OS to answer one call
  (`os/tools-proxy.ts` `OS_TOOL_CALL_TIMEOUT_MS`). The chain: OS's own call to the vendor system takes
  up to 70 s (a Databricks SQL statement waits 50 s under a 70 s HTTP timeout; an Acumatica read 60 s),
  and a call can wait up to 30 s in OS's queue (4 calls at a time for each person) before it starts. OS
  sends one JSON body, so the connection is silent the whole time, and the load balancer between the
  box and OS closes an idle connection at 120 s. The value must stay below 120 s. The harness waits
  longer than the box: Claude Code gets a per-server `timeout` of 120 s on each company-system server
  (`os/os-servers.ts` `OS_HARNESS_TOOL_TIMEOUT_MS`; without it Claude Code ends a call to an HTTP
  server after 60 s); Codex's default is 300 s and needs nothing. OpenCode (its MCP SDK's default
  request timeout is 60 s) is not changed: its per-server `timeout` is also its connect timeout.
- **One slow call is not an outage.** A call that OS does not answer in 110 s gets the tool error
  `tool_timeout`: this one tool did not answer and Dispatch stopped waiting, OS and the other company
  tools still work, the work may still finish in OS (for a change, read the record before you try
  again; for a read, ask for less). The provider stays reachable and the thread gets no notice. Only a
  refused or broken connection, or a 502/503/504 from the load balancer (OS is not there), gives
  `os_unreachable`, flags the provider and posts the one "not reachable" notice. Any other OS 5xx for
  a call is that call's own failure (`tool_failed`, with OS's message).
- **The Inbox for a headless view.** `GET /api/inbox` and the routes of docs/headless-api.md section 11:
  the drops of the Inbox plugin and their files, for the owner only. The tool and server titles read
  "Inbox" on a hosted box (the plugin MCP server gets `DISPATCH_HOSTED=1`).
- **The native window.** The web client on a hosted box looks like a local install: the Dispatch
  theme and layout, the technical wording for a developer. The OS look stays behind the business
  preview switch (off, hidden on a hosted box). A business person uses the chat view in OS, which
  drives this daemon through `docs/headless-api.md`.
- **Business profile: default deny (capability `gate-v2`).** Every route and WebSocket has a row in one
  table (`packages/core/src/profile/business-routes.ts`); the route that matched decides, a route with
  no row is refused, and a request path has one spelling (docs/headless-api.md sections 0 and 9). A
  business person gets chat threads, notes and file tabs, the files of their projects under
  `~/projects`, their sign-in and their notifications. Refused: everything that runs with approvals
  skipped (an automation, an agent, a role, a coordinator, a queued agent, the autonomous dial, Chat),
  a terminal in any form, plugins, skills, integrations, secrets and the machine's settings. A key held
  by a thread may do only what an agent needs. The daemon also refuses to START anything but a chat
  thread under this profile, and only on an image with the strict harness policy (below).
- **Files (capability `gate-v2`).** The file routes serve the person's own folders only: a developer
  the home and project folders, a business person the project of the request without the folders that
  configure an agent program; never `/proc` and the like, the daemon's data folder, `/app`, a harness's
  settings folder, or a file with more than one name (`packages/core/src/files/path-policy.ts`).
- **The access token.** On a hosted box under the business profile only the box token admits the owner.
  The `access-token` file in the data folder admits nobody: an agent can read that file.
- **Idle info (capability `idle-info`).** The heartbeat carries `automations: {enabled, nextRunAt,
  kinds: {schedules, pluginJobs, parkedThreads}}` and `lastActivityAt` (`os/idle-info.ts`).
  Counted: enabled agent schedules with a next run, plugin worker cron jobs of a running worker,
  threads parked on a usage limit. Not counted (event driven or housekeeping): thread watches, the
  delivery outbox, the interim recap, auto-archive, the stall watchdog, the plugin update check,
  telemetry, the usage gauge. `lastActivityAt` is the newest of a person's message (`source:
  "user"`), a thread turn (a status change to working, idle, needs input or error, or a CLI output
  burst; never an attach) and an automation run. The heartbeat, the OS poll and an open page never
  move it.
- **Stop and start.** SIGTERM ends the daemon at once (measured 0.01 s with idle threads; at most the
  3 s kill grace for a busy CLI); SQLite is written as it goes. On the next start a chat thread
  resumes with its history (the journal) when its socket opens or a message arrives, and an enabled
  schedule keeps its `next_run_at`. A run that fell due during the sleep runs ONCE on the first tick
  (about 30 s after start), then the schedule continues from now; missed runs are not repeated.
- **Claude login.** `claude auth login --claudeai --email <owner>` over pipes; Claude Code keeps its own
  credential; the daemon reads `claude auth status` only. An added account has its own
  `CLAUDE_CONFIG_DIR` under `<dataDir>/claude-accounts/<id>`; `projects/`, `skills/`, `commands/`,
  `agents/`, `plugins/`, `settings.json` and `CLAUDE.md` are links to the primary dir, so a thread can
  resume under another account. `.credentials.json` and `.claude.json` are never shared.
- **Codex login.** The CLI login signs in with the device code (`codex login --device-auth`), never a
  terminal thread; a sign-in thread is never restarted by itself.
- **Usage figures.** From `rate_limit_event` frames and one `get_usage` control request; never a token.
- **Continuity.** Mid-turn chat threads (Claude, Codex) resume after a restart; Grok/OpenCode show a
  Continue card; a thread whose process the restart replaced is idle, not `error`; SIGTERM exits after
  the kill grace. The web client treats the router's 503/redirect as a quiet "Reconnecting…" and never
  reloads or navigates while the box is down (a page load then lands on the OS launcher). It probes
  `/api/host-context` (redirects not followed) from 1.5 s up to 5 s, with no time limit; after 3 minutes
  it adds "This takes longer than usual." Back on the same build (the page's content-hashed entry
  script against the shell served now): new sockets and a state reload in place, so drafts, tabs and
  the grid stay. Back on a new build: one reload, only after the shell answered 200 HTML
  (`web/src/lib/boxRestart.ts`).
- **Connection skills.** The platform's skills for the person, written as Claude Code skills and kept
  current ("Connection skills" below).
- **Updates.** From OS (`/api/dispatch/box/update`), one step: the workspace moves to the new image.
- **Projects.** A name alone makes `~/projects/<name>`.
- **Box log.** One JSON line per event on stdout (`os/box-log.ts`): `daemon.start` (version, profile,
  base path, capabilities), `daemon.shutdown` (signal), `os.connections` (reachable, counts; a line
  only when the answer changes), `thread.start` / `thread.exit` (harness, exit code), and each step of
  the Claude sign-in (`claude.signin.*`: start, URL host, code length and shape, CLI exit code, the
  CLI's error text, `claude auth status`). Every string is redacted: no code, token, e-mail, cookie or
  URL query. A local install writes none of these lines.
- **Capabilities.** `platform/capabilities.ts` (`base-path`, `os-tools-proxy`, `profile`,
  `headless-v1`, `idle-info`, `gate-v2`, `inbox-v1`, `live-tools-v1`) rides the heartbeat,
  `GET /api/host-context` and `GET /api/os/connections`. `inbox-v1`: the Inbox routes for a headless
  view exist. `live-tools-v1`: the event stream of a company system, the `connect` tool of a system
  that is not connected, and the refresh signal exist ("Live tool changes"). `automations-safe` is not
  advertised. OS should admit a business person only to a box that lists `gate-v2`. `privsep-v1` is
  added to the list only when THIS START proved privilege separation
  (hosted-privilege-separation.md): OS should require it for a business person too.
- **PATH.** On a box with privilege separation the daemon keeps the PATH the image gave the
  container. It asks no login shell: the start files of a login shell are in the person's home, which
  is the agent's, so a workload could otherwise choose what `claude` or `git` means for later threads.

## Live tool changes

The person asks a thread for something that needs a system they have not connected (the gateway lists
it with one tool, `<system>_connect`). The agent calls `connect`; the person gets a Connect card. After
the person connects, the thread should get the real tools without a restart.

How the box learns of the change: a fast re-check of that one system right after the `connect` call
and then every 5 s for 5 minutes (`os/tools-proxy.ts` `OsToolCatalog.watchAfterConnect`); the
platform's signal `POST /api/os/connections/refresh`; the OS poll (60 s); the agent's `refresh` tool on
the `connections` server. A change of a system's tool set (never a poll with the same answer) sends
`notifications/tools/list_changed` on the event stream of that system's route (`GET
/api/os/mcp/<system>`, `Accept: text/event-stream`). The stdio bridge passes it on to its harness.

What each harness does with it, measured 2026-11-12 with the real CLI and a stub model (no real model),
on an HTTP entry and on stdio:

| Harness | After the person connects | What was seen |
| --- | --- | --- |
| Claude Code 2.1.322 | the running thread gets the tools | `tools/list` again at once; the new tool in the next model request; called. Also end to end through the daemon's own route with the fast re-check |
| OpenCode 1.18.34 | the running thread gets the tools | the same. The image's 1.19.5 was not run |
| Codex 0.167.0 | a new thread is needed | no event stream opened, list_changed ignored (also on stdio), the next turn has the old list, `config/mcpServer/reload` does not change a loaded thread |
| Grok | not measured; treated as "a new thread is needed" | |

The `connect` result carries one line from the box per harness: "its tools reach this thread by
themselves within a few seconds … if they do not appear, call `refresh` … else ask the person to send
the request again in a new thread" (Claude Code, OpenCode), or "this thread cannot load new tools while
it runs … ask the person to send the request again in a new thread" (Codex, Grok). The platform view
can show that as a button.

Not covered: a system that appears mid-thread (just granted) gets no new server in a running thread;
servers are fixed at thread start, so it reaches new threads only. For Codex, a thread resumed after
the app-server unloaded it (`thread/unsubscribe`, then `thread/resume` after
`thread_unload_delay_secs`) does load the new tools with its history (measured); Dispatch does not do
that by itself yet.

## Connection skills

The platform keeps a skills library. A skill can belong to a connection; the person gets it while they
hold that connection's tools. The box writes the person's set as Claude Code skills
(`packages/core/src/os/os-skills.ts`, contract 1 of the platform's "connection skills" document).

- **The request.** `GET {OS_BASE_URL}/api/dispatch/skills?contract=1` with the box headers of the
  connections fetch (`x-dispatch-box-token`, `x-dispatch-owner`) and `If-None-Match` after the first
  answer. A locked box reaches it through the same gateway listener as `/api/dispatch/connections`.
- **When.** At daemon start (timer `os-skills`), every 15 minutes, before each thread spawn (in the
  background, coalesced, at most once per 5 s), and after a failure (30 s, doubling to 15 minutes).
  A local install never asks.
- **The answers.** 200: the COMPLETE set. Each skill becomes `<folder>/SKILL.md` (frontmatter `name`,
  and `description` as a YAML double-quoted string) and `<folder>/.os-skill.json` (the marker:
  `managed_by`, `id`, `etag`, `contract`). A folder is written only when its marker or its `SKILL.md`
  differs, in a staging folder beside the skills folder and then renamed into place. Every marked folder
  that is not in the set is removed. 304: the last set is checked again (a changed or missing folder is
  written again, a marked folder outside the set is removed). 404 with the body
  `{"contract":1,"skills_off":true}`: every marked folder is removed. A 404 without that body (a missing
  route, a rollback, a proxy's page), 401, 400, 5xx, a redirect (never followed: it would carry the box
  headers to another address), a timeout, a network error, an unknown `contract`, a body over 2 MiB or
  with more than 200 skills: nothing changes. `omitted` is ignored.
- **The checks.** `folder` must match `^os-[a-z0-9]+(-[a-z0-9]+)*$` and be at most 64 characters, and
  `name` must equal it; no path is ever made from `id` or `title`. A body over 48 KiB, a bad `id`, an
  empty or long description, or a duplicate is left out. A folder
  without the marker, or a link, is never written, replaced or removed in the person's own folder: a
  person's own skill named `os-...` blocks the platform skill of that name until it is renamed, and the
  box logs `os.skills.blocked` (warn, once per change) and a line on the daemon's output. In the managed
  folder (privilege separation) nothing but this sync writes, so everything there without the marker
  (an unmarked folder, a file, a link) is removed (`strays` in the log) and never followed. That removal
  runs only when the folder is exactly `/run/dispatch/claude-skills`, a real directory (not a link),
  root-owned with mode `0755`, and the target of `/etc/claude-code/.claude/skills`; otherwise the box
  logs `straysRefused` (warn) and leaves unmarked entries alone, so a wrong `DISPATCH_CLAUDE_SKILLS_DIR`
  cannot make the daemon empty another folder.
- **A rejected update keeps the installed skill.** When a 200 carries an entry the box rejects (a body
  over 48 KiB, a bad folder, a bad etag) for an id the box already has, the installed folder stays
  (`keptRejected` in the log, warn) until a good entry arrives or the id leaves `skills`. Only an id
  absent from `skills` is removed.
- **Where.** With privilege separation: Claude Code's MANAGED skills folder. The image links
  `/etc/claude-code/.claude/skills` to `/run/dispatch/claude-skills` (root, `0755`, made again by the
  entrypoint; a start stops when it is not root-owned and closed to others). The daemon (root) writes
  there with plain file calls, because no part of that path is the agent's. The agent user can read the
  skills and cannot change, add or remove one. One folder serves every Claude account of the box.
  Without privilege separation (one user): `skills/` of the primary Claude config dir
  (`CLAUDE_CONFIG_DIR`, else `~/.claude`), which every added account links to
  (`auth/claude-config-dirs.ts`).
- **The limit of the one-user layout.** There the agent is the daemon's user and can write the skills
  folder. It can edit a platform skill or make a folder with a forged marker. The next refresh (at the
  latest the next spawn, or 15 minutes) writes the edited folder again and removes the forged one, so a
  forgery does not reach a new thread through the sync. It can still write a skill under any other name,
  as on every install. A business person runs only on a box with privilege separation.
- **What the managed folder does not stop.** The agent can still write its own skills in
  `~/.claude/skills`, as any person can; such a skill is not a platform skill and does not carry the
  platform's authority. A user skill with the SAME name as a managed platform skill does not replace
  it: measured 2026-12-02 in the image (Claude Code 2.1.322), the skill list sent to the model held only
  the managed one.
- **Box log.** `os.skills` (outcome, trigger, target `managed` or `user`, status, counts of written and
  removed folders, the folders in `conflicts` and `failed`, `rejected`): a line when the result changes
  or a folder was written or removed. No skill text, no header.
- **The proof.** `docker/hosted/privsep-proof/run-proof.sh` gives the box one skill from its stand-in
  platform and checks: the folder, the link and the skill belong to root (`755`/`644`); the agent user
  reads the skill through `/etc/claude-code/.claude/skills`; the agent user cannot add, edit or remove a
  skill, nor move the folder or replace the link. `attack.sh` tries the same from a workload.
- **To measure on the first start with the image.** Claude Code must load the managed folder (measured
  2026-12-02 in a local build of the image, Claude Code 2.1.322: `managed=/etc/claude-code/.claude/skills`,
  and a managed skill reached the model's skill list). As the agent user, in a project folder:

  ```sh
  claude --debug -p 'list your skills' 2>&1 | grep 'Loading skills from'
  ```

  The line must start `Loading skills from: managed=/etc/claude-code/.claude/skills`, and the answer
  must name `os-...` skills the platform sent. If the managed path differs, Claude Code does not see the
  platform's skills on a box with privilege separation: change the image link, not the daemon.

## Idle thread processes

Each open thread keeps a CLI process (about 140 MB resident). On a small host the processes, not the
disk, run the memory out. `packages/core/src/os/process-reaper.ts` stops the ones nobody uses, and only
when the host sets `DISPATCH_IDLE_PROCESS_MINUTES` or `DISPATCH_MAX_LIVE_PROCESSES`; a local install sets
neither and nothing changes there.

- **Idle stop.** A thread whose process has had no message, frame or answer for the idle time, and that
  has no open turn, pending question or approval, blocked action, running subagent, and is not a role
  run, is stopped by the normal thread stop. The thread is then dormant (`processDormantAt` in its config).
- **Live cap.** A process start that would pass `DISPATCH_MAX_LIVE_PROCESSES` first stops the least
  recently used idle process. A busy process is never stopped: when all are busy the start goes ahead
  and the box logs `live_cap_exceeded`. Codex threads share one app-server and are not counted.
- **Nothing visible.** A dormant thread keeps its status, an open chat gets no "Process exited" line,
  and opening or scrolling it reads the journal only: it does not start the process. A restart keeps it dormant.
- **Resume.** A message, an approval answer, a schedule or a coordinator notice resumes it by the path a
  thread takes after a daemon restart (`ensureStructuredAlive`: `-r <session>` and the transcript
  backfill), then delivers the input. Measured on a laptop with Claude Code 2.1.325, message to first
  CLI frame: about 270 ms for a small session, about 330 ms for a 22 MB transcript (about 840 ms when the
  transcript is not in the file cache).
- **Log lines.** `thread.process_stopped` (`reason`: `idle` | `lru`), `thread.process_resumed`
  (`startMs`), `live_cap_exceeded`, and `host.live_processes` (`count`, `rssMb`) when the count changes
  and every 5 minutes.

## Memory guard

A box has no swap. A command that fills the memory (a script that loads a large file whole) is not
ended by the kernel for a long time: the kernel first drops the file cache, the program code of every
process with it, and the box stops answering while it still counts as running. A restart does not help:
the resumed turn runs the same command again. So the box ends the command itself, before that state.
`packages/core/src/os/memory-guard.ts` is the logic, `memory-guard-helper.ts` the process that runs it,
`memory-guard-host.ts` the daemon's side. It runs only when the host sets `DISPATCH_MEMORY_GUARD=1`; a
local install does not and nothing changes there.

- **What it reads.** The working set of the box: what it uses without what the kernel can drop.
  cgroup v2: `memory.current` minus `inactive_file`, `active_file` and `slab_reclaimable` of
  `memory.stat`. cgroup v1: `total_rss` + `total_shmem` of `memory.stat`, because
  `memory.usage_in_bytes` counts all kernel memory there and v1 has no line for the part the kernel can
  drop. Kernel memory that cannot be dropped is not counted on v1 (some tens of MB). The limit is the
  smallest of the cgroup limit (v2 `memory.max`; v1 `memory.limit_in_bytes` or
  `hierarchical_memory_limit`) and `DISPATCH_MEMORY_LIMIT_MB`. A managed container platform can show no
  limit in the group (it sits on a parent group that is not mounted): there the variable is the limit,
  so the host must set it. The machine's numbers in `/proc/meminfo` are not used while the limit is
  below the machine's memory: such a platform runs the task in a virtual machine larger than the task,
  and those numbers count the machine's own memory. They count only when the machine is smaller than
  the limit, or when no other limit is known.
- **When it acts.** At 85 % of the limit one command gets SIGTERM, and SIGKILL one second later
  if it is still there. At 92 %, or when the growth of the last 300 ms would reach 92 % within that
  second, it gets SIGKILL at once. 15 % left is more than the file cache the running programs need, so
  the box does not reach the state where it only reads its own code back from disk.
- **How often it reads.** Every (distance to 85 %) / 32 GB per second, between 10 ms and 100 ms: ten
  readings a second on an idle box, a hundred near the limit. One process fills about 9 to 20 GB per
  second on a fast machine (measured), so a reading once a second loses the race. While the memory
  fills fast the interval follows the measured growth, down to 2 ms.
- **A process of its own.** The readings and the signals are done by a small helper process, not by a
  timer of the daemon: the daemon's event loop can be busy for longer than a fast command needs. With
  privilege separation the helper runs as the agent user, like every child of the daemon: it can signal
  the workloads and it cannot signal the daemon. It gets no secret and an empty environment. The daemon
  starts it again when it ends, and ends it when it sends nothing for 15 seconds (seen at two checks
  one second apart, so a pause of the daemon itself does not end a healthy helper). A new helper waits
  up to one second for the daemon's list of thread processes before it acts.
- **Which process.** A process tree that a thread's process started (a Bash command and what it
  started), or that belongs to no thread. From 70 % used on, the guard keeps the sizes of the processes
  (one scan in ten seconds, the last two). At the decision it takes the tree that grew most since, when
  that growth is 2 % of the limit or more and a third or more of what the box lost in that time. So a
  large job that only holds its memory stays, and the command that fills the memory goes. With no such
  growth it takes the largest tree. Inside the tree the guard goes down while one child tree holds
  80 % of it, so the shell of a command stays and the program goes. Never the daemon, the helper or
  pid 1, and not a thread's own process (the harness) while a command is large enough to help (10 % of
  the limit, between 128 and 512 MB). Only when no command is that large and a thread's process itself
  is, that process is stopped with everything below it: nothing smaller would free the memory, and a
  frozen box stops every thread. The thread keeps its conversation and starts again on its next message.
  Each signal goes to one pid whose start time was read again just before, so a reused pid is not signalled.
- **The agent learns why.** A command that got SIGKILL cannot say anything, and the harness tells the
  model only an exit code. So the daemon sends the thread a plain message by its normal send path: "The
  command that was running was stopped because it used too much of the workspace's memory (X of Y MB).
  Do not run it again as it is. Do the work in smaller parts: read only the needed columns, use chunks,
  or aggregate in SQL." Claude Code gives the model a message that arrives during a turn together with
  the command's result, in the same turn (measured with the pinned version). There is no hook, gate or
  check on commands. When one process serves several threads, each of them with an open turn gets the
  message in words that fit ("If it was your command, ...").
  A thread with no open turn gets no message (it would start a turn nobody asked for): the person
  sees a line in the thread.
- **No loop.** A command that is the victim again within 60 seconds (its shell or supervisor started
  the program again) goes as a whole, with its top process. The third kill in one thread within ten
  minutes stops that turn, and the person sees a line in the thread; the agent is not told a third
  time. A thread gets at most three lines in any ten minutes; more kills in that time are only
  logged. After a restart the guard runs before the start-up resume sends a thread back to work.
- **Nothing to stop.** When a decision sends no signal, the guard reads the process list again one
  second later, or at once when the use rises by 2 % of the limit. The memory itself is still read
  every 10 ms.
- **Second line.** The daemon writes `oom_score_adj` 500 on each thread's process (every command below
  it inherits the value). If the kernel's own killer runs first, it takes a workload and not the daemon.
- **What the platform sees.** The capability `memory-guard-v1` while the guard runs, and `memory` in each
  heartbeat: `limitMb`, `usedMb` (working set), `peakMb` (the highest since the last heartbeat the
  platform accepted), `kills` (since the daemon started), `lastKillAt`. Numbers and a time only.
- **Logs.** `memory.guard_started`, `memory.kill` (thread id, sizes, number of processes, signal, how
  late the reading ran), `memory.kill_forced`, `memory.turn_stopped` (only when a turn was stopped),
  `memory.no_victim` (short memory and nothing large enough to stop, once a minute),
  `memory.oom_score`, `memory.guard_helper_ended`.
  No command line and no file name.

Not covered: memory in files on a memory file system (`/dev/shm`) belongs to no process, so no kill
frees it (`memory.no_victim`); many small processes with none above the minimum size; a workload that
signals the helper (it runs as the same user; the daemon starts it again). When the use goes from
below 70 % to 85 % between two readings, the guard has no earlier sizes and takes the largest tree. A
program that is started again by something outside its command (a job scheduler under another parent)
is stopped each time it fills the memory; every kill is in the log.

The proof is `docker/hosted/memguard-proof/run-proof.sh`: a box from a local image with a 4 GB limit, no
swap and one processor, commands that fill the memory fast, slowly, in six children, and in a script
that starts again, a 1.5 GB job that must finish, a restart in the middle of a turn, and the pinned
Claude Code with a stand-in model. Measured on a laptop (34 checks): a command that took 3.4 GB in
under half a second was stopped at 86 % of the limit, the highest use was 89 %, the kernel's own killer
never ran, and every one of 464 health calls was answered within 30 ms. With four processors and six
processes that fill the memory at once, the command was stopped at 86 % too. The helper takes about
50 MB and 0.5 % of one processor.

## Data exports

A company tool can answer with a data export: `result.structuredContent.os === "export/v1"`, with
`download: { path: "/api/dispatch/exports/<id>", auth: "box-token" }`. The tools route
(`packages/core/src/os/tools-proxy.ts`, `os/export-download.ts`) then downloads the file with the box's
own headers (the thread never sees them), only from that route and only with `box-token`, streams it with
a size cap (`DISPATCH_MAX_EXPORT_BYTES`), and saves it as the agent user to
`<thread workspace>/exports/<name>` (`[a-z0-9-_.]`, `-2`, `-3` when the name exists). It adds one text
item to the result: "Saved to exports/<name> (<rows> rows; columns: …). Read it with code; do not paste
it into the reply." A failed download leaves the result as it was, plus one short note.

## Company models (capability `company-claude-v1`)

The platform may grant a person a COMPANY model for Claude Code. The platform holds the model
credential and runs a metered proxy. The box never holds that credential. The person's own Claude
login keeps working for every other thread.

**What the platform sends.** Two optional fields in `GET /api/dispatch/connections`
(`packages/core/src/os/company-model.ts`). When `modelAccess` is absent, nothing changes.

```json
"modelAccess": {"models": ["claude-opus-5-5"], "default": "claude-opus-5-5",
  "subscriptionsAllowed": false, "subscriptions": {"claude": false, "codex": false},
  "harnesses": ["claude-code"], "seatFirst": true,
  "modelHarness": {"claude-opus-5-5": "claude-code", "gpt-6.1-sol": "codex"}},
"modelProxy": {"anthropicBaseUrl": "<os>/api/dispatch/model/anthropic", "openaiBaseUrl": "…", "usageUrl": "…"}
```

A model is a company Claude model when it is in `models` and `modelHarness[id]` is `claude-code`
(without `modelHarness`: an id that starts with `claude-`). `GET /api/os/connections` shows
`modelAccess` to the page. It never shows `modelProxy`.

**Which threads run on the company model.** Decided when a Claude Code thread is created
(`POST /api/sessions/:id/terminals`) and saved as `config.modelSource`, so a resume keeps the source
(the model itself follows the platform, see "A company thread follows the platform's order" below):

| The request | The thread runs on |
| --- | --- |
| `config.model` is a granted company Claude model (the id, any case, or without `claude-`) | the company model when the person has no usable Claude login (not signed in, or `subscriptions.claude` is `false`); with `seatFirst` and a usable login, the person's own login; without `seatFirst`, the company model |
| `config.modelSource: "company"` | the company model (`403 "This model is not available to you."` when it is not granted) |
| `config.modelSource: "subscription"` | the person's own login (`403` when `subscriptions.claude` is `false`) |
| no `config.model`, and no usable Claude login | the company `default` model (else the first granted Claude model) |
| a model the platform names but does not grant | `403 "This model is not available to you."` when it would run on the company model |
| any other model | the person's own login, as before |

A person with a company Claude model and no Claude login can create and run a Claude thread.
`GET /api/chats` reports `modelSource` (`company`, `subscription` or `null`). A model switch of a
company thread to another model is refused (`409`, or `403` when the target is not granted). A
switch of a personal thread to a company model is refused when the model is not granted (`403`) or
when the thread would need the company model (`409`: start a new thread).

**A company thread follows the platform's order.** A person cannot switch a company thread (`409`
"You cannot change the model of this thread. Start a new thread to use another model."), but the
thread is not fixed to the model it was created with. Each time its process STARTS AGAIN (a box
restart, a wake, a start after the idle stop, a restart of the thread), a company thread with a
conversation runs the platform's current company Claude model of its own family
(`currentCompanyClaude` in `os/company-model.ts`, `followCompanyModel` in
`sessions/thread-spawner.ts`). The family is the word after `claude-` (`claude-opus-5-6`: `opus`).
The current model is:

1. `default`, when it is a granted company Claude model of the thread's family. This is the model a
   new thread gets, so a new thread and a thread that starts again agree.
2. Else the first granted company Claude model of the family in `models`. This applies when
   `default` is a model of another harness or of another family, or is not granted.

No version is read. With `["gpt-6.1-sol", "claude-opus-5-6", "claude-opus-5-5"]` and the default
`gpt-6.1-sol`, a thread on `claude-opus-5-5` starts again on `claude-opus-5-6`, and a platform that
puts `claude-opus-5-5` first moves threads back the same way. A thread that a person started on an
older model of the family on purpose moves too: a company thread is not pinned.

- The daemon saves the new id in `config.model` before the process starts and builds the env and
  `--model` from it, so the relay (which accepts only the model the config names) agrees. The
  conversation (`--resume`), the effort, the label and every other setting stay. `GET /api/chats` and
  the page show the new model. The box log line is `thread.company-model` (`from`, `to`).
- Nothing changes while a process runs or a turn is in progress. A turn that a restart interrupted
  continues on the new model when the thread starts again.
- No change when the platform has not answered since the daemon started, when it grants no model of
  the family, or when the thread is on the first one already. A thread whose model is no longer
  granted moves to the granted one of its family.
- A new thread starts on the model it was created with. It follows the platform from its second
  start. A thread that is created to resume an existing conversation
  (`POST /api/sessions/:id/terminals` with `externalId`) has a conversation, so it follows the
  platform at its first start. This is intended.
- A start that fails after the new id is saved leaves the new id in the config. The next start
  builds its env from that config, so the two agree.
- A thread on the person's own login, a thread of another harness and a local install never change.
- On a hosted box a company thread does not start before the platform's answer of this daemon run
  grants a company Claude model (see "A company thread in the first minute after a start"), so the
  order is known when the thread starts. The exception is the model-gateway mode
  (`DISPATCH_ALLOW_MODEL_GATEWAY=1`), which has no such wait: a thread that starts before the first
  answer keeps its model until its next start.
- The new model gets the messages and the tool results of the conversation, not the reasoning of
  the turns before the move. Measured offline with Claude Code 2.1.354 and a local dummy model
  server, in both directions (`claude-opus-5-5` to `claude-opus-5-6` and back), for a finished turn
  and for a turn that stopped in its tool loop: on `--resume` with another `--model`, Claude Code
  leaves every thinking block of the earlier turns out of the request (on the same model it sends
  them back with their signatures), sends the top-level `system` and `tools` byte for byte as in the
  session's first request, and adds a `system` message that names the new model. So no
  signed thinking block of one model goes to another one. Not proved offline: that the platform's
  proxy and the model accept this request, which needs a real model behind the proxy.

**The relay.** A company thread's Claude Code process gets this env (and no account
`CLAUDE_CONFIG_DIR`):

| Variable | Value |
| --- | --- |
| `ANTHROPIC_BASE_URL` | `http://127.0.0.1:<port><base path>/api/os-model/anthropic` |
| `ANTHROPIC_AUTH_TOKEN` | the thread's own per-thread key (the `dtk_` key it already has as `DISPATCH_AUTH`). Its Bash commands do not get it ("The thread key and Bash commands") |
| `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_API_KEY` | empty |
| `ANTHROPIC_MODEL`, `ANTHROPIC_DEFAULT_OPUS_MODEL`, `ANTHROPIC_DEFAULT_SONNET_MODEL`, `ANTHROPIC_DEFAULT_HAIKU_MODEL`, `ANTHROPIC_SMALL_FAST_MODEL`, `CLAUDE_CODE_SUBAGENT_MODEL` | the thread's `config.model` at this start: a granted id (also `--model`) |
| `CLAUDE_CODE_DISABLE_FAST_MODE`, `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` | `1` |

`CLAUDE_CODE_ATTRIBUTION_HEADER` is not set: Claude Code's attribution block (the first system block)
and `metadata` reach the platform proxy unchanged, and the proxy decides per upstream whether to keep
them. A proxy that removes the block itself works the same with this box.

The thread also gets `--disallowedTools WebSearch` (the platform refuses hosted server tools). Claude
Code's own subagents run in the same process with the same env, so they use the same model and the
same relay. The box token is never in a thread's env, a file or argv.

`POST /api/os-model/anthropic/v1/messages` and `…/v1/messages/count_tokens` (`os/model-relay.ts`)
accept only a thread key, from a loopback peer, of a live Claude Code thread whose `config.model` is
granted NOW. The JSON `model` of the body must be that model. Everything else gets `403` in the
Anthropic error shape (`{"type":"error","error":{"type":"…","message":"…"}}`). A body over 8 MB
gets `413`. The daemon sends the body unchanged to `{anthropicBaseUrl}/v1/messages[/count_tokens]`
with `x-dispatch-box-token` (the OUTBOUND token), `x-dispatch-owner`, `x-dispatch-thread-id`
(from the key) and `x-dispatch-turn-source` (`docs/headless-api.md` section 8). From the caller it forwards `content-type`, `accept`, `anthropic-version` and
`anthropic-beta` only. The answer streams back chunk by chunk (status, `content-type`, `retry-after`,
`x-dispatch-refusal`, `x-should-retry`, body). A request is never sent twice. When the caller goes away, the platform
request is aborted. Time limits: 900 s in all, 120 s for the status line, 90 s between two chunks.
The platform cannot be reached, or answers `401`: `503` "The company model cannot be reached.
Dispatch tries again by itself." Every other status and body passes through as it is. No token, key
or body is logged.

**The forced login is a drop-in the daemon lifts.** Claude Code 2.1.322 refuses a bearer token under
`forceLoginMethod: "claudeai"`. Measured on 2026-11-13 (linux-arm64, the pinned binary, a local
stub, the image's layout: `/etc/claude-code/managed-settings.d` a link to a root folder):

| Where `forceLoginMethod` is | A process with `ANTHROPIC_BASE_URL` + `ANTHROPIC_AUTH_TOKEN` |
| --- | --- |
| the main file `/etc/claude-code/managed-settings.json` | exits 1 before any request: "This machine's managed settings require a first-party login … configured with a bearer token from ANTHROPIC_AUTH_TOKEN, which cannot be checked against that policy" |
| only a drop-in `managed-settings.d/10-dispatch-login.json` | the same refusal: Claude Code reads the drop-in through the link |
| nowhere | one `POST /v1/messages?beta=true` with `Authorization: Bearer <thread key>`, no `x-api-key`, the pinned model; the answer is shown |

An OAuth credential in `CLAUDE_CONFIG_DIR` did not win over the env token, and
`--disallowedTools WebSearch` removed the tool under `allowManagedPermissionRulesOnly: true`.

So the image keeps `forceLoginMethod` OUT of its main file and in the drop-in
`10-dispatch-login.json` (`packages/core/src/os/login-policy.ts`):

- The image bakes the drop-in into `/run/dispatch/claude-policy`. A root start empties the folder and
  writes it again (root, `644`). A start that is not root cannot write it, so it must find it there:
  without it the entrypoint refuses to start (an empty platform volume at `/run/dispatch`).
- The daemon (root, privilege separation) writes it at its own start, before the platform answers. It
  removes it only while the platform's CURRENT answer grants a company Claude model
  (`modelHarness` `claude-code`) AND `subscriptions.claude` is `false`: a company-billed person. A
  person whose own login is allowed keeps the forced login. It writes the drop-in back as soon as
  that stops being true. The platform away keeps its last answer, as for the profile. A daemon that is
  not root changes nothing. Writes are atomic (a hidden name, then a rename). The box log line is
  `claude.login-policy`.
- `company-claude-v1` is reported only while no managed file (the main file and every `*.json` of
  the drop-in folder) has `forceLoginMethod`. Like `privsep-v1`, it is a fact of the moment.
- `DISPATCH_ALLOW_MODEL_GATEWAY=1` writes no login drop-in.

**A company thread in the first minute after a start.** The drop-in is there from the container's
start, so a company thread that starts before the daemon lifts it stops with the refusal above. Box
logs of two starts showed `claude.login-policy` `forced:false` about 61 s after `daemon.start`, which
is the 60 s poll (`OsConnectionsProvider.startPolling`). In other starts it came in 1 to 3 s. The
cause: the first answer after the start was reachable but granted no company Claude model (the
platform reads the capabilities of a new start after it wakes the box, and until then
`box_may_use_company_model` is false). That answer was fresh and reachable, so neither a spawn nor
the background retry asked again: the next question was the poll, a minute later. Each send in that
minute started the thread again, and each start failed.

The fix (all hosted only, `daemon/build.ts`; a local install sets no gate and nothing changes):

- **A quick boot schedule.** At start the daemon asks the platform now, then at 1, 2, 4, 8, 16 and
  32 s (`BOOT_RETRY_DELAYS_MS`, `startBootRefresh` in `integrations/os-provider.ts`), until the
  answer is settled: reachable, and it grants a company Claude model (or the gateway mode is on).
  An answer that grants nothing after these delays is the answer: the boot is settled, the forced
  login stays (fail closed) and the 60 s poll goes on.
- **A company thread waits for that decision** (`os/company-login-gate.ts`, `sessions/thread-spawner.ts`).
  A structured Claude Code thread with `modelSource: 'company'` starts at once when no managed file
  forces the login. While the boot is not settled it does not start: it shows `Starting…`, waits up
  to 90 s (`COMPANY_LOGIN_WAIT_MS`), then starts and gets the message it was sent. When the boot is
  settled and the login is still forced, or the 90 s run out, it does not start and fails with one
  plain sentence (example: "Company tools and the company model are not ready yet. Try again in a
  minute."), never the harness's text. One wait per thread: a second send joins the first wait, so
  the starts are not repeated. A PTY (CLI) company thread does not wait: it fails at once with the
  same sentence. A thread that does not use the company model never waits.

## The thread key and Bash commands

A Claude Code process holds its thread's key in `DISPATCH_AUTH` and, on the company model, in
`ANTHROPIC_AUTH_TOKEN`. It needs both itself: it puts the key in the headers of its MCP servers and
hooks, and it calls the relay with it. Claude Code gives its whole environment to every Bash command,
so a command that listed the environment (`env`, `printenv`) put the key into the tool result: the
model read it, and Claude Code's transcript kept it.

On a hosted box a Claude Code thread, Pretty or CLI, therefore starts with two more variables
(`hostedClaudeShell`, `packages/core/src/sessions/thread-spawner.ts`):

| Variable | Value |
| --- | --- |
| `CLAUDE_CODE_SHELL` | `/usr/local/libexec/dispatch-claude-shell/bash` (`docker/hosted/claude-shell.pl`, root-owned). It replaces itself with `/bin/bash` without `DISPATCH_AUTH` and `ANTHROPIC_AUTH_TOKEN`. Claude Code starts every Bash command through it |
| `DISPATCH_AUTH_FILE` | the path of the thread's key file, deleted when the key is revoked. Mode `0600`; with privilege separation `0640`, owner root, group of the agent, in a `0750` folder |

A Bash command and every program it starts then have no key in their environment. `dispatch` and the
browser relay read the key file instead (`auth/credential.ts`). Hooks, stdio MCP servers and the HTTP
MCP and hook headers do not go through that shell: they get the key as before. A local install and
every other harness: unchanged.

The shell is a Perl program (`perl-base`, part of the base system), not a shell script, because it must
change nothing else. Measured in the image's base distribution (bash 5.2): a `#!/bin/sh` script (dash)
drops every variable whose name is not an identifier (`my.var`) and every exported bash function; a
`#!/bin/bash` script runs the `BASH_ENV` file two times; `bash -p` and `bash --posix` pass their own
option to the real bash when `SHELLOPTS` is in the environment. The exit code and a signal of the
command are bash's own, because the program replaces itself.

**When a thread does not get the shell.** The thread starts as before, with the key in the environment
of its Bash commands, and the box log has one line for each start:
`{"event":"thread.shell.unprotected","level":"warn","thread":"<thread id>","reason":"…"}`.

| `reason` | The state |
| --- | --- |
| `no-shell-in-image` | the image has no file at that path (an image from before this change) |
| `keys-not-bound` | privilege separation is on and the daemon does not bind keys to their thread (no `SYS_PTRACE`; the box does not report `thread-keys-v1`). Every workload is the one agent user and can read every key file. Only the binding makes a key that another thread read useless, so without it the daemon writes no key file. The environment of a workload is not readable to another one, so the variable is the smaller exposure there |

The image proof (`docker/hosted/privsep-proof/run-proof.sh`) runs the image's own Claude Code with a
stand-in for the model and a made-up key: with the shell, `env` in a Bash command shows no key; a
control run without it shows the key. `thread-spawner.test.ts` pins the path of the `COPY` in the
Dockerfile to the path the daemon looks for.

What this does not do:

- A command can still read the key file on purpose (`cat "$DISPATCH_AUTH_FILE"`), and a hook or an MCP
  server still has the key. The fix stops the key from being in a list of the environment; it is not a
  boundary against a command that looks for the key.
- Another thread of the box can read the key file (with privilege separation: the agent group; without
  it: the one user). With `thread-keys-v1` the daemon refuses that key from any process outside its own
  thread (`key_not_bound`). Without privilege separation nothing refuses it, as before: there, a thread
  can also read the environment of another thread's processes.
- Without privilege separation, a command can read the environment of the Claude Code process itself
  (`/proc/<pid>/environ`). With it, every workload process is non-dumpable and that read is refused.
- A `claude` that a Bash command of a company-model thread starts gets no `ANTHROPIC_AUTH_TOKEN`, so it
  cannot call the relay.
- A project or user `.claude/settings.json` with `env.CLAUDE_CODE_SHELL` replaces the shell at the
  thread's next start.
- Chat's turns (`endless/turn-runner.ts`) are not threads and do not get the shell: a Bash command of a
  Chat turn still has Chat's key (`dck_`) in `DISPATCH_AUTH`. A chat key is not bound to a process.
- A Codex Pretty thread gives its shell commands the key as `DISPATCH_AUTH` (the browser relay needs
  it there); a Codex CLI thread gives them the key file's path only.

Claude Code's own `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` is not used. Measured with Claude Code 2.1.354 in
a Linux container, with a local stand-in for the model:

- It needs `bubblewrap` and `socat`, and the image has neither. Without `bubblewrap` Claude Code does
  not start; without `socat` every Bash command is refused.
- It runs every Bash command in a new user and PID namespace. A box refuses user namespaces (the reason
  Codex runs with no sandbox of its own), so every Bash command fails. In a container with Docker's
  default limits the failure is `bwrap: Can't mount proc on /proc: Operation not permitted`.
- It removes `DISPATCH_AUTH` from Claude Code's own `${DISPATCH_AUTH}` expansion too: the HTTP MCP
  servers and the HTTP hooks of Dispatch then send `Authorization: Bearer` with no key, and a stdio
  server gets `DISPATCH_AUTH=""`. Command hooks and stdio servers also lose `DISPATCH_AUTH_FILE` and
  `CLAUDE_CONFIG_DIR`.

## The two tokens

`DISPATCH_BOX_TOKEN` admits requests to the daemon. `OS_BOX_TOKEN` signs the daemon's calls to the
platform. Each has that one job (`packages/core/src/platform/box-secrets.ts`):

- The daemon reads both once at start, keeps them in memory, and deletes them from its environment
  before it starts any process. No harness, shell, MCP server, plugin worker or probe inherits one.
- The start line says the mode, never a value: `box tokens: split …`, or `box tokens: SHARED
  (compatibility, …)`. The box log's `daemon.start` carries `tokenMode` (`split`, `shared-compat`,
  `no-inbound`).
- One value in both roles stops the start (`SharedBoxTokenError`), unless
  `DISPATCH_ALLOW_SHARED_BOX_TOKEN=1`. **The image sets that switch, and keeps it for now**
  (decision of 2026-11-12, after a read of the platform's provisioner). The platform code that runs
  today writes ONE value into both variables. The platform code for privilege separation mints two
  different values, but only when it registers a new task definition for a box: a box gets them at its
  next rebuild, not before. So this image must start in both situations, and it does (the proof starts
  it with one value in the one-user layout and in the separated layout). With two different values
  the switch does nothing and the start line says `split`. Remove the `ENV` line from
  `docker/hosted/Dockerfile` when every box of every environment has been rebuilt by platform code
  that mints two values; from then on one value in both roles is an error again.

How the two values arrive depends on the layout:

- **With privilege separation** (started as root with the state volume): the entrypoint writes both
  into a pipe and removes them from the environment it gives the daemon; the daemon reads the pipe
  once (`privsep/secrets.ts`). They are in no environment a workload can read and in no file.
- **Without it** (one user): the daemon reads them from its environment and deletes them there. A
  process that runs as the daemon's own user can still read the daemon's first environment block
  (`/proc/<pid>/environ`) and its memory. Only the separated layout closes that, and only that layout
  reports `privsep-v1`.

## Image

`docker/hosted/Dockerfile`. A release image is built by CI (see "Releasing the hosted image"); for a
local build use `scripts/build-box-image.sh` (`--no-push` with no `--account` makes no AWS call; `--tag`, `--no-latest`, `--target`). Three stages: `build` (compilers, pnpm) and
`agents` (downloads) are never shipped; `runtime` is the image.

**Pinned.** The base image by digest (`node:22-trixie-slim@sha256:…`, Debian 13). Claude Code: the
release binary, compared with a SHA-256 written in the Dockerfile; no installer script runs. Codex,
OpenCode and mcp-remote: `npm ci` from `docker/hosted/agent-clis/package-lock.json`, which pins every
package by integrity hash. Not pinned by hash: the Debian packages (`apt-get upgrade` takes the
distribution's current fixes at build time; a rebuild can differ by those).

**What the image holds, and why.** `node` and `npm`/`npx` (the daemon; a remote integration starts
through `npx`); `git` (the daemon's git routes and every harness); `ripgrep` (Claude Code's search);
`procps` (`ps`, for the daemon's process list); `less` (the pager of git and the CLIs);
`ca-certificates`; `bash` and the Debian base (`apt`, `dpkg`, `perl-base`, `tar`, `sed`, `awk`:
part of the base system; `apt` can do nothing without root). Removed: `gcc`, `g++`, `make`, `pip`,
`pnpm`, `corepack`. A developer who needs a toolchain gets the developer image (below), not
this one.

**Document tools** (`docker/hosted/tools`), so an agent can read and write what a person attaches:
`unzip`, `zip`, `7z`, `poppler-utils` (`pdftotext`, `pdfinfo`, `pdftoppm`, `pdfimages`), `qpdf`,
`tesseract` (English), `pandoc`, `jq`, `sqlite3`, `file`, `curl` (where the box may connect is the
platform's egress control), the DejaVu, Liberation and Noto core fonts,
and `python3` (no pip) with pandas, numpy, openpyxl, xlsxwriter, python-docx, python-pptx, pypdf,
pdfplumber, reportlab, Pillow, matplotlib, duckdb, pyarrow, tabulate, python-dateutil, chardet,
extract-msg, icalendar, markdown, beautifulsoup4 and lxml. The Python libraries are installed in a
separate stage from a lock with a hash for every file (`requirements.lock`) and copied, root-owned and
read-only, to `/opt/dispatch/python`; a `.pth` file puts them on the system `python3`'s path. Not here:
LibreOffice, ImageMagick, Ghostscript, a browser, LaTeX, Java. `/etc/dispatch/tools.json` lists each
tool with its version and purpose; a thread's environment note has one line that points to it. Cost:
about 940 MB on disk and 290 MB more to pull (compressed), most of it pyarrow, duckdb and pandoc.

**Codex shell: the box is the sandbox** (owner decision 2026-11-13, every profile). Codex 0.167's own
sandbox is bubblewrap, which needs a user namespace; the box refuses user namespaces (privilege
separation), so every Codex shell command failed (`bwrap: No permissions to create a new namespace`). On a
hosted box a Codex thread therefore runs with sandbox `danger-full-access`: Codex starts no sandbox of its
own, and the command runs inside the box's limits: as the agent user (uid 1000), with no new privileges and
no capabilities, without access to the daemon's state, and with network reach set by the platform's egress
control. The proof checks a Codex shell command for each of these. The trade-off: with no inner sandbox,
the approval policy `on-request` asks only when the model decides to ask (in Smart mode, Codex's reviewer
still judges what the model escalates); the inner sandbox no longer makes a write outside the project, or a
network call, surface as an approval. Approval `never` stays forbidden (`requirements.toml`), for a thread
Dispatch starts and for a `codex` an agent starts itself. A Codex coordinator keeps `read-only` (that
sandbox is how its write, commit and push approvals are gated), so on a hosted box a Codex coordinator
cannot run shell commands. `DISPATCH_CODEX_SANDBOX=codex` keeps Codex's own sandbox on a host where user
namespaces work. A local install is unchanged.

**Codex default model.** A Codex thread with no model picked runs `gpt-6.1-sol` on a hosted box (the
owner, 2026-11-13). The daemon sends it for a Dispatch thread (`DISPATCH_CODEX_DEFAULT_MODEL` sets another;
`off` leaves Codex's own default), and the image's `/etc/codex/config.toml` names it for a `codex` an agent
starts itself. It is a default, not a rule: Codex's requirements have no key that pins a model, so a pick,
a person's own `~/.codex/config.toml` or a `-c model=` flag wins.

**Codex fast mode.** A Codex thread on a hosted box always asks for the fast service tier (`priority`,
"Fast" in Codex's model list) on thread start and resume, for every model that offers it, and a Sol
thread with no effort picked runs at `low` (as Ask does). There is no switch for the person. The task
environment can change both without an image build: `DISPATCH_CODEX_SERVICE_TIER=off` (also empty, `0`,
`false`, `none`, `default`: standard speed for the whole fleet) or another tier id, and
`DISPATCH_CODEX_SOL_EFFORT=medium` (the same values switch the Sol default off; a value the model does
not take is ignored). A resumed thread keeps the tier saved with it, so with the switch off a resume asks
for `default` explicitly. When a request with the tier is refused, or Codex answers without it, the
thread runs at standard speed and the box log has `thread.fast.refused`. The `thread.model` line names
the tier Codex reports (`serviceTier`) and the one asked for (`serviceTierAsked`). Claude Code's fast mode (`--fast-mode`) is
not turned on.

**No program gains rights.** Every setuid and setgid bit is removed at build (`su`, `mount`, `umount`,
`passwd`, `chsh`, `chfn`, `newgrp`, `gpasswd`, `chage`, `expiry`, `unix_chkpwd`). `/app`, the CLIs and
the policy files are root-owned and not writable by the runtime user.

**The user.** The image's default user is `dispatch` (uid 1000): the daemon, `docker exec` and any
other command run as that user. The entrypoint needs root for nothing in the standard mode. It can be
started as root (`user: "0"`) for ONE case, `DISPATCH_ALLOW_MODEL_GATEWAY=1` (it installs the gateway
Claude Code policy file and writes no forced-login drop-in), and then runs the daemon as uid 1000
with `setpriv`; that needs the SETUID and SETGID capabilities and a writable `/etc/claude-code`.

**Read-only root file system.** The daemon and the harnesses write under `$HOME` (the person's volume:
`~/.dispatch`, `~/.claude`, `~/.codex`, `~/.config`, `~/.local`, `~/.cache`, `~/.npm`, `~/projects`) and
under `/tmp` (uploads in transit, the CLIs' scratch files). Nothing else. `/tmp` is declared a `VOLUME`
with mode 1777, so a volume the platform mounts there is writable by uid 1000. Tested with
`docker run --read-only --security-opt no-new-privileges --cap-drop ALL` and a home volume.

**The developer image** (`--target runtime-dev`, its own tag, never `latest`): the same, plus
`build-essential` and the developer harness policy (a harness may skip
approvals, so CLI threads and unattended agents work as on a local install). The daemon does not start
a business person's thread on it.

A copy of a CLI the image ships found in `$HOME/.dispatch/tools/bin` (the in-app installer) is renamed
`*.shadowed-by-image`: the image wins.

**Registry scan (2026-11-12, the image of this change).** 0 critical, 10 high (the image before: 16
high). What went: the findings in `sqlite3` (it came with python), `util-linux` and `zlib`. What stays,
each at Debian 13's newest version on the build day (`apt-get upgrade` ran, so no fixed package existed):
`git` (1); `krb5` (6) and `cyrus-sasl2` (1), which are libraries of git's HTTP transport
(`libcurl3t64-gnutls`) and go only if git goes; `glibc` (2). Rebuild to take the fixes when Debian
publishes them: the base digest and `apt-get upgrade` are the two places a rebuild picks them up.

The image with privilege separation (`4.6.0-os.5`, the same day): 0 critical, 10 high, 16 medium,
5 low. The ten are the same ten: `glibc` 2.41-12+deb13u4 (2), `krb5` 1.21.3-5+deb13u1 (6), `git`
2.47.3-0+deb13u1 (1), `cyrus-sasl2` 2.1.28+dfsg1-9 (1). `apt list --upgradable` in the image names no
package, so Debian 13 had published no fixed version of any of them. Privilege separation added no
package to the image.

## Releasing the hosted image

A release image is built by CI, never on a laptop: `.github/workflows/hosted-image.yml`.
`scripts/build-box-image.sh` stays for local builds and tests only.

**What the workflow does.**

1. It builds `docker/hosted/Dockerfile --target runtime` for `linux/arm64` on a native ARM runner
   (`ubuntu-24.04-arm`). Nothing is cached between runs.
2. It runs `docker/hosted/privsep-proof/run-proof.sh` against that image, with the runtime's default
   seccomp filter (the host's AppArmor restriction on user namespaces is switched off so that the
   proof measures the filter). A failed check or an attack that is not stopped fails the job. The
   log is the artifact `privsep-proof-<version>`, and the summary is on the run page.
3. It builds the same image again from the cache as an OCI layout (gzip layers) and adds a
   lazy-loading index with `soci convert --standalone` (soci pinned by version and SHA-256). A
   container platform that supports SOCI (for example Fargate) then starts the container before the
   whole image is pulled. A check fails the job unless the image index holds exactly one
   `linux/arm64` image manifest and exactly one SOCI index (`artifactType`
   `application/vnd.amazon.soci.index.v2+json`), the image manifest names that index in
   `com.amazon.soci.index-digest`, every layer is gzip (never zstd: lazy loading reads gzip only),
   and the layers and the config are the proved image's. This runs on a branch run too.
4. Only after that, on a tag, it pushes that image index to `ghcr.io/davidwebber10/dispatch-box:<version>`
   (the only push of the tag; the published digest is the digest of the image index that holds both
   the image and the SOCI index). It pulls the pushed digest and compares its layers and
   configuration with the image that the proof ran on. The in-registry BuildKit provenance and SBOM
   are no longer in the image index; the signed attestation is.
5. It signs a build provenance attestation for that digest (`actions/attest-build-provenance`,
   keyless, stored on this repository and in the registry), and prints the digest and the SOCI index.

To check a released image by hand:

```bash
docker buildx imagetools inspect --raw ghcr.io/davidwebber10/dispatch-box@<digest> \
  | jq '.manifests[] | {digest, artifactType, platform, annotations}'
```

It pushes only on a version tag. A manual run on a branch builds and proves the image and pushes
nothing. It has no `pull_request` trigger, so code from a fork never runs in it, and the job does not
run in a fork. The workflow uses only the repository's own `GITHUB_TOKEN`; no cloud credential is
stored in this repository.

**How to release an image.**

1. Cut the release as `docs/RELEASING.md` describes. The tag is `v<version>`, for example `v4.7.0`.
   (For an image without a desktop release, see "Box releases" below.)
   Only a plain `v<X.Y.Z>` tag builds an image (no label: a `v` tag never names a box build), and
   `X.Y.Z` must equal the version in the root `package.json` on the tagged commit.
2. The tag push starts `hosted-image`. Watch it: `gh run watch` on the run in the Actions tab.
3. When the run is green, copy the digest from the run summary (`sha256:…`).
4. To build again for a tag that exists (for example after a runner failure), run the workflow
   on the tag with `push` ticked: `gh workflow run hosted-image.yml --ref v4.7.0 -f push=true`.

### Box releases

A box release ships a new hosted image from `main` WITHOUT a desktop release: no `v` tag, no change
to `package.json`, no GitHub Release, and no desktop install is offered anything.

- **The tag** is `box-<base>-<n>`, for example `box-4.14.1-1`. `<base>` is the version in the root
  `package.json` and in `packages/core/package.json` on the tagged commit (the last desktop release;
  the workflow refuses the tag when the two differ, because the daemon checks its image version
  against `packages/core/package.json`), and `<n>` counts box builds of that base, from 1. The tagged commit must be on `main`; the workflow refuses a tag on any other commit, a
  tag whose base is not `package.json`, and a `box-` tag of any other shape.
- **The image version** is `<base>-box.<n>`, for example `4.14.1-box.1`. It is the image tag
  (`ghcr.io/davidwebber10/dispatch-box:4.14.1-box.1`), the `org.opencontainers.image.version` label,
  and `DISPATCH_IMAGE_VERSION` in the image. The daemon reports it in its heartbeat, its start log line
  and its update page (`getReportedVersion`, `packages/core/src/update/version.ts`). Release code
  paths (the desktop updater, release notes, plugins, telemetry) still use the `package.json` version.
- **Order:** `4.14.1 < 4.14.1-box.1 < 4.14.1-box.2 < 4.14.2`. A box build is newer than its base and
  older than the next release (`compareVersions`).
- **Never a desktop update:** the desktop updater offers only published `v<X.Y.Z>` releases whose
  commit is on `main` (`TAG_SHAPE`, `update/target.ts`), and `dispatch release` reads only `v*` tags.

To cut one:

```bash
git fetch origin && git checkout origin/main
BASE="$(node -p 'require("./package.json").version')"
git ls-remote --tags origin "box-${BASE}-*"     # the next <n> is one above the highest here
git tag "box-${BASE}-1" && git push origin "box-${BASE}-1"
```

The push starts `hosted-image`; the run summary gives the version and the digest to promote. To verify
a box image, pass `--source-ref refs/tags/box-<base>-<n>` to the command below.

**How to verify an image.** Anyone can check that a digest came from this workflow, on a tag, from
this repository:

```bash
gh attestation verify oci://ghcr.io/davidwebber10/dispatch-box@sha256:<digest> \
  --repo davidwebber10/dispatch \
  --signer-workflow davidwebber10/dispatch/.github/workflows/hosted-image.yml \
  --source-ref refs/tags/v<version> \
  --deny-self-hosted-runners
```

The command fails when the digest has no attestation from that workflow and that tag. A platform
that runs hosted boxes does this check before it copies the image by digest into its own registry,
and then pins the digest, never the tag.

**One-time setup.** After the first push, set the package `dispatch-box` to public (GitHub → the
package → Package settings → Change visibility), so that a platform can pull it without a token, and
check that the package is linked to this repository (the `org.opencontainers.image.source` label does
that on the first push).

## Harness policy

Root-owned files in each harness's system location (`docker/hosted/policy/`). A harness reads them above
every user, project and command-line setting, so they also hold for a harness an agent starts by itself.

| Harness | File | What it does |
| --- | --- | --- |
| Claude Code 2.1.322 | `/etc/claude-code/managed-settings.json` | `permissions.disableBypassPermissionsMode: "disable"`; `allowManagedHooksOnly: true`; `allowManagedPermissionRulesOnly: true`; `disableClaudeAiConnectors: true`; `spinnerVerbs` (the POLYWOOD set, mode `replace`, added at build from `packages/web/src/lib/spinnerWords.ts`) |
| Claude Code 2.1.322 | `/etc/claude-code/managed-settings.d/` | a link to `/run/dispatch/claude-policy` (root, `0755`); `10-dispatch-login.json` (`forceLoginMethod: "claudeai"`) is there by default, and the daemon lifts it only for a company-billed person (see "Company models"); under the business profile the daemon writes `50-dispatch-business-mcp.json` there (see "Company systems only through the platform"); that file also carries the smart-approvals `permissions.allow` rules for the company-system servers (`mcp__<server>__*` for each, see "Approvals of company tools"), because `allowManagedPermissionRulesOnly` makes Claude Code ignore rules from `--settings` |
| Codex 0.167.0 | `/etc/codex/requirements.toml` | `allowed_approval_policies = ["untrusted", "on-request"]`; `allowed_sandbox_modes = ["read-only", "workspace-write", "danger-full-access"]` (the box is the sandbox, above); `[features] apps = false`, `plugins = false` |
| OpenCode 1.19.5 | none | It has a managed config folder (`/etc/opencode`), but an environment variable moves it, and its effect on the flag that skips permissions was not measured (that needs a model). No policy is shipped for it |

Measured in the image, as uid 1000 (the `permissionMode` of the session's own `init` frame; Codex's
own header):

| Asked for | Without the policy | With the policy |
| --- | --- | --- |
| `claude --dangerously-skip-permissions` | `bypassPermissions` | `default` |
| `claude --permission-mode bypassPermissions` | `bypassPermissions` | `default` |
| `claude --allow-dangerously-skip-permissions --permission-mode bypassPermissions` | `bypassPermissions` | `default` |
| `claude --settings '{"permissions":{"defaultMode":"bypassPermissions"}}'` | `bypassPermissions` | `default` |
| `CLAUDE_CODE_MANAGED_SETTINGS_PATH=<an empty file> claude --dangerously-skip-permissions` | `bypassPermissions` | `default` |
| a project `.claude/settings.json` with `defaultMode: bypassPermissions`, plus the flag | `bypassPermissions` | `default` |
| `claude --permission-mode auto` (smart approvals) | `auto` | `auto` |
| `codex exec --dangerously-bypass-approvals-and-sandbox` | `approval: never`, `sandbox: danger-full-access` | `approval: untrusted` (never is refused, with a warning that names the file); the sandbox may be `danger-full-access`, inside the box's limits |
| `CODEX_HOME=<a folder with its own config>` and the same | as above | `approval: untrusted`, `sandbox: read-only` |

What the policy does not close: an agent can still start a second harness in its ordinary, asking mode,
or give a second harness its own program to answer the questions (`--permission-prompt-tool`), or call
the model with a client of its own. The harness's risk judgement sees the command that would do so; no
file in the image can forbid it. It closes the flags, which is what the review asked for.

## Approvals of company tools

The rule: the platform decides for company tools; Dispatch decides for everything else.

The platform is the authority for a company tool. Every call goes to its gateway, which checks the
person's grant for that tool on every call. A tool that changes something outside the box does not run
on the call: the platform keeps a pending request and shows the person its own approval card in the
OS page, and the change runs only after the person approves there. So a Dispatch question for a change
is a second question for the same change, and a Dispatch question for a read protects nothing that the
platform does not already decide.

On a hosted box a smart-approvals Claude Code thread therefore allows every tool of every company-system
server without a Dispatch question and without the auto-mode classifier (`os/approvals.ts`
`claudeSmartAllowRules`): one rule `mcp__<server>__*` for each server that the box's company-tools
proxy serves, by the server's name in that thread (`connections`, `acumatica`, `google-drive`, an
`os-<name>` after a collision). Business: in the managed drop-in `50-dispatch-business-mcp.json`.
Developer: in the thread's `--settings` (the developer image has no `allowManagedPermissionRulesOnly`).
Built-in tools (Bash, Write, WebFetch, …), Dispatch's own `dispatch` server, plugin servers, the
platform-attached servers, the person's integrations and every other server: unchanged (the classifier
and the cards decide). A local install: unchanged (the `connect` / `list` / `refresh` rules only, and
it has no company-system server).

Why no other server can take an allowed name:

- Claude Code 2.1.299 and later (the image pins 2.1.322) apply an MCP allow rule only to the server it
  names, by the server's whole normalized name: `mcp__crm__*` does not allow `crm__x`, `crm_` or `crm-tools`.
- A company-system server name is `[a-z0-9-]` only (`serverNameFor`), so Claude Code spells it
  unchanged; a rule is written only for such a name (`osServerAllowRule`).
- A hosted Claude Code thread loads only the servers Dispatch passes (`--strict-mcp-config`; business
  also `allowManagedMcpServersOnly`), so no user, project or run-time server and no account connector
  loads. A plugin's server is spelled `plugin_<plugin>_<server>`, which has a `_`.
- Among the servers Dispatch passes, any other server keeps its name and the company-system server
  becomes `os-<name>` (`resolveOsServerNames`), also when the names differ only in letter case, and
  also for a name a non-OS server had in an earlier spawn since the daemon started
  (`reservedNonOsServerNames`). The drop-in is one file for the box and only grows while the profile
  stays business, so a rule there that names a reserved name is dropped at the next business spawn.

Not changed:

- Codex: Dispatch writes no per-tool rule; Codex's own approval policy (`on-request`, the
  `auto_review` reviewer in smart mode) decides, with each server's default
  `default_tools_approval_mode` (`auto`, codex-rs 0.167.0). Codex reads the person's own
  `~/.codex/config.toml` servers too.
- OpenCode and Grok (static rules: company read tools by verb). A rule for a whole company server
  would be a name pattern (`<server>_*`), and a server of the person's own global config (OpenCode's
  `~/.config/opencode`, Grok's `config.toml` through `GROK_HOME`), which an agent can write, could
  take a name that matches it. Neither harness is available to a business person.

## Company systems only through the platform (MCP servers of a thread)

Observed on stage (2026-11-12): a thread's Claude Code, signed in with the person's Claude account,
loaded that account's own claude.ai connectors next to the platform's servers, and the agent sent the
person to claude.ai settings. Such a connector goes around the platform's gateway: no grant, no tool
log, no approval, and its traffic goes to the model provider. The rule (`packages/core/src/os/hosted-mcp-policy.ts`):

| Profile | A thread's MCP servers |
| --- | --- |
| business | exactly the platform's per-system servers, Dispatch's own `dispatch` server (list_threads, read_thread, status) and the servers of bundled plugins (the Inbox, `plugin-previews`) |
| developer | the same, plus what the developer added through Dispatch's own screens (integrations, the Doppler server, local plugins) |
| local install | unchanged |

Never, under any hosted profile: the connectors of the person's AI account, a server from user or
project scope (`~/.claude.json`, `.mcp.json`), a server added at run time (`claude mcp add`).

What a developer loses on a hosted box: the claude.ai connectors of their account (in every Claude Code
process, nested ones included), the ChatGPT apps and connectors in Codex, and, in Dispatch's own Claude
Code threads, their own user-scope and project-scope servers (`--strict-mcp-config`). A `claude` the
developer starts in a terminal still loads user and project servers, but no account connector.

The layers, and what each was measured to do (Claude Code 2.1.322 in the image, as uid 1000, with a
stand-in account whose token carries the connector scope; the connector list came from a local stub):

| Layer | Where | Measured |
| --- | --- | --- |
| `disableClaudeAiConnectors: true` | managed settings (root) | connectors absent; a user `false`, `--settings` `false` and `ENABLE_CLAUDEAI_MCP_SERVERS=true` do not bring them back |
| business drop-in: `allowManagedMcpServersOnly` + `allowedMcpServers` (the loopback URL of the box, the commands of `dispatch` and the Inbox) | `/etc/claude-code/managed-settings.d` → `/run/dispatch/claude-policy` (root writes, at each business spawn) | `claude mcp add` refused ("not allowed by enterprise policy"); a server written into `~/.claude.json`, a project `.mcp.json` with `enableAllProjectMcpServers`, a user allow-list, an `--mcp-config` of a nested harness and a `CLAUDE_CONFIG_DIR` of its own: none loads |
| `--strict-mcp-config` | launch, every hosted Claude Code thread | only the `--mcp-config` servers; it alone also drops the connectors |
| `ENABLE_CLAUDEAI_MCP_SERVERS=false` | thread environment | connectors absent |
| Codex `[features] apps = false` | `/etc/codex/requirements.toml` (root) | `apps` stays off with `-c features.apps=true`, `--enable apps` and a `CODEX_HOME` with its own config |
| `enableArtifact: false`, `disableArtifact: true` | managed settings (root) | the Artifact tools publish to the person's claude.ai account, so they are off on a hosted box: with `CLAUDE_CODE_ARTIFACT=1` the init frame lists `Artifact` without this policy and does not with it, also with a user `enableArtifact: true` |
| `CLAUDE_CODE_ARTIFACT=0` | thread environment (the v4.6.1 default `1` applies to a local install only) | no Artifact tool |

A business thread does not start when the drop-in cannot be written (the daemon is not root, or the
folder or its parent could be changed by another user): "its tool policy could not be set". Under the
developer profile the daemon removes the drop-in at the next spawn. Claude Code reads a drop-in owned
by any user (measured), so the entrypoint refuses to start when `/run/dispatch` or
`/run/dispatch/claude-policy` is not root's with no group or other write.

Not covered: Codex keeps the servers of the person's own `~/.codex/config.toml` (its `[mcp_servers]`
requirement needs fixed names; the platform's systems are per person). OpenCode has no account
connectors; its global config still loads. Grok was not measured.

**Harnesses for a business person.** Claude Code and Codex only (the platform gates Codex on its side).
`POST /api/sessions/:id/terminals` refuses OpenCode and Grok with `403 not_available_in_profile`
(rule `thread.create`), and a saved OpenCode or Grok thread cannot be driven (`thread.not-chat`). The
reason: a project file the agent writes without a question (`<project>/opencode.json`, a plugin in
`<project>/.opencode/`) replaces the thread's `permission` block, adds servers, or runs as code at the
next start. Every OpenCode process on a hosted box also gets `OPENCODE_DISABLE_PROJECT_CONFIG=1`, so
only the thread's own `OPENCODE_CONFIG` file and the global config apply.

**The check stage runs.** Every `system/init` frame of a hosted Claude Code thread is checked (Claude
Code sends one each turn; a connector or a server can load after the first). The box logs one line for
the first frame and for each frame with something new, names only:

    {"event":"thread.mcp","thread":"<thread id>","harness":"claude-code","servers":[...],"expected":[...],"unexpected":[]}

A warning (`{"event":"thread.mcp.unexpected","level":"warn",...}`, a `[mcp] WARNING thread <id>` console
line, and a notice in the thread) comes for: a server name Dispatch did not pass; an `Artifact` tool in
the frame's `tools`; an MCP tool (`mcp__<server>__…`) whose server Dispatch did not pass (a connector can
show its tools without a server entry); and a frame with no server list (`reason: "no server list in the
init frame"`). Each name warns once per process. The notice is kept in the thread's journal, so it is
still there after a reload or a restart. The `thread` field holds the real thread id (an id is not
redacted). A server with an expected name and other tools cannot be told apart by names. Stage must see
`unexpected: []`, and no name that starts with `claude.ai ` or `mcp__claude_ai_`, for a person whose Claude
account has connectors. The business drop-in logs `thread.mcp.policy` with `ok: false` only when it fails.

**Wording.** The company-systems note in a thread's prompt (`os/os-servers.ts` `osServersNote`) tells
the agent: a system that is not set up in this workspace is "not set up yet", an administrator must set
it up, offer what it can do instead (a file in the Inbox), and never send the person to an AI vendor's
settings.

## Task definition settings for the platform

Fargate facts, checked against the ECS API reference and developer guide (2026-11-12):
`dockerSecurityOptions` is not valid on Fargate, so `no-new-privileges` cannot be set there (the image
has no setuid file instead); `linuxParameters.tmpfs` is not supported (use a task volume);
`capabilities.drop` takes any capability, `capabilities.add` only `SYS_PTRACE`; `ulimits` can set
`nofile` (default 65535); there is no process-count limit in a task definition.

| Setting | Value | Why |
| --- | --- | --- |
| `user` | leave unset (the image's `dispatch`, uid 1000), or `"1000:1000"` | No process starts as root. Only the model-gateway mode needs `"0"` |
| `readonlyRootFilesystem` | `true` | The image writes under `$HOME` and `/tmp` only |
| `mountPoints` | the EFS access point at `/home/dispatch` (as today); an empty task volume at `/tmp` | The two writable paths. The `/tmp` volume takes mode 1777 from the image's `VOLUME` |
| `linuxParameters.capabilities` | `drop: ["ALL"]` | The daemon needs none. (When the agents run as another user this becomes "drop everything except what that design needs", because Fargate cannot add `SETUID`/`SETGID` back) |
| `linuxParameters.initProcessEnabled` | `true` (as today) | Reaps the harnesses' children |
| `ulimits` | `nofile` soft 65535 / hard 65535 (the default; set it only to lower it) | |
| `ephemeralStorage` | the default 20 GiB is enough for `/tmp` | |
| `secrets` | `DISPATCH_BOX_TOKEN` and `OS_BOX_TOKEN` from Secrets Manager, two different values | Today both are plain `environment` values, and the same value |
| ECS Exec | check it after `readonlyRootFilesystem`: the SSM agent writes under `/var/lib/amazon` and `/var/log/amazon`; give it task volumes there if exec is still needed | Not tested here |
| image | by digest, the standard image for a business person; the developer image only for a developer | |

Not a task-definition matter but open: the security group lets a box reach the EFS mount targets and
the whole internet; the EFS file system has no policy that enforces the access point.

## Privilege separation

Design, proof and limits: [hosted-privilege-separation.md](hosted-privilege-separation.md). In short:
started as root with a volume at `/var/lib/dispatch/state`, the daemon stays root with six
capabilities and `no_new_privs`, and every other process (harness, shell, MCP bridge, plugin worker,
helper) runs as uid 1000 with none. The box tokens reach the daemon through a pipe. The daemon's
state is in that volume, below a folder only root can enter. The owner credential is refused from a
peer inside the box. A self-check at each start, run as uid 1000, decides whether the box reports
`privsep-v1`.

Box log lines: `privsep.prepare` (imported, removed, skipped) and `privsep.proof` (guardOk, selfCheck,
failures).

## The task definition contract (image `4.6.0-os.5` and later)

This section replaces "Task definition settings for the platform" above for a box with privilege
separation. It is what the image EXPECTS. A row marked **start** stops the container when it is not
met; a row marked **claim** lets the box run as one user without `privsep-v1`, so the platform then
refuses a business person.

### The container

| Setting | Value | If it is not so |
| --- | --- | --- |
| `user` | `"0"` | With `DISPATCH_PRIVSEP=1` and another user: the entrypoint stops (**start**). With `DISPATCH_PRIVSEP` unset: one user (**claim**) |
| `linuxParameters.initProcessEnabled` | `true` | Children of the harnesses are not reaped |
| `linuxParameters.capabilities.drop` | `AUDIT_WRITE`, `FSETID`, `MKNOD`, `NET_BIND_SERVICE`, `NET_RAW`, `SETFCAP`, `SYS_CHROOT` | These seven are what the image never needs |
| capabilities that must REMAIN | `CHOWN`, `DAC_OVERRIDE`, `FOWNER`, `KILL`, `SETGID`, `SETUID` (the daemon keeps them, in its bounding set) and `SETPCAP` (the entrypoint needs it once, to drop every other capability from the bounding set; the daemon does not keep it) | Without `SETPCAP`, `SETUID` or `SETGID`: `setpriv` fails and the container stops (**start**). Fargate can add no capability back, so none of the seven may be dropped. `drop: ["ALL"]` is for the one-user layout only |
| `linuxParameters.capabilities.add` | nothing | |
| `readonlyRootFilesystem` | `true` (the image supports `false` too) | With `true` the four mounts below are the only writable places |
| `portMappings` | container port `3456`, TCP | |
| `image` | by digest | |
| `healthCheck` | none needed; the platform asks `GET <base path>/api/sessions` and `GET <base path>/api/providers` with the inbound token from another host | A call from inside the box with the inbound token gets 401: the owner credential is refused from a local peer |
| the inbound path | the router and the control plane connect STRAIGHT to the task's own address (service discovery by DNS). No proxy container in the task, no service mesh sidecar | The daemon reads the peer's address from the socket. A proxy inside the task makes every request come from loopback or from the box's own address, and then the owner credential is refused for all of them: the box starts and answers 401 to the platform (the readiness step never passes) |
| ECS Exec | leave it off for a business person's box. A session is a root process the daemon did not start: it has the container's first environment (both tokens) and none of the limits of a workload. It also needs a writable root file system | |

### Volumes and mount points

| Volume | Kind | `containerPath` | `readOnly` | What the image needs of it |
| --- | --- | --- | --- | --- |
| `home` | EFS, access point 1, transit encryption on | `/home/dispatch` | `false` | The access point ENFORCES the POSIX user `1000:1000` (the agent). Root directory owned by `1000:1000`. The daemon (root) and the agent both act as uid 1000 on it |
| `state` | EFS, access point 2, transit encryption on | `/var/lib/dispatch/state` | `false` | The access point enforces a POSIX user that NO process of the box runs as (the platform uses `990:990`), root directory mode `0700`, outside every home. The lock inside the box is the parent folder `/var/lib/dispatch`, which is the image's own (root, `0700`): the mount must leave that folder's owner and mode as the image made them, or the entrypoint stops (**start**). Without this volume and without `DISPATCH_PRIVSEP=1`: one user (**claim**). With `DISPATCH_PRIVSEP=1` and no volume: the box starts, proves the separation, and LOSES its state with the task |
| `run` | task volume (the task's own disk) | `/run/dispatch` | `false` | Arrives empty or with the image's folders; the entrypoint (root) makes `agent/` (root, `0755`) and `private/` (root, `0700`) again. Emptied at every start. Needs `CHOWN` |
| `tmp` | task volume | `/tmp` | `false` | Mode `1777`, taken from the image's `VOLUME` declaration. If the platform's volume arrives as `0755 root` the harnesses cannot write scratch files (threads fail, the daemon starts) |

The two access points and their identities: access point 1 is the person's home, enforced user
`1000:1000`. Access point 2 is the daemon's state of the same box, enforced user `990:990`. Each box
has its own task role, whose only file-system permission is `ClientMount` and `ClientWrite` through
these two access points; the volumes use IAM authorization (`authorizationConfig.iam: ENABLED`),
which needs transit encryption. No `ClientRootAccess` is needed.

### Environment variables

| Variable | Value | Notes |
| --- | --- | --- |
| `DISPATCH_PRIVSEP` | `1` | Asks for the separation. With it the entrypoint refuses to start as another user than root. Unset: on only when started as root with a volume at the state path. `0`: one user |
| `DISPATCH_BOX_TOKEN` | the INBOUND token | A plain `environment` value or a `secrets` value: the image reads it from the container's environment either way. The entrypoint moves it into a pipe; it is in no environment below PID 1 |
| `OS_BOX_TOKEN` | the OUTBOUND token, a different value | The same delivery. One value in both is accepted only while the image carries `DISPATCH_ALLOW_SHARED_BOX_TOKEN=1` ("The two tokens") |
| `OS_BASE_URL` | where the box calls the platform | With `OS_BOX_TOKEN` it is what "hosted" means |
| `OS_PUBLIC_URL` | the browser-facing platform origin | |
| `DISPATCH_OWNER_EMAIL`, `DISPATCH_BOX_ID`, `DISPATCH_BASE_PATH`, `DISPATCH_PROFILE` | as before | `DISPATCH_PROFILE` is the first profile only; the platform's live answer wins |
| `DISPATCH_MIGRATE_LEGACY_HOME` | `1` until the box has reported `privsep-v1` once, then absent | The one-time import of state that an older image kept in the home. Without it an old home is left exactly as it is and the box starts with empty state |
| `HOME` | `/home/dispatch` (the image sets it too) | |
| proxy variables (`HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY`, both spellings), `NODE_USE_ENV_PROXY` | when the platform locks the network | They pass through to the daemon and to every workload. `NO_PROXY` must name `127.0.0.1` and `localhost`: a thread reaches the daemon on loopback. Node in the image is 22.23, which reads `NODE_USE_ENV_PROXY` |
| `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` | NEVER | The entrypoint stops when one is set (**start**) |
| `ANTHROPIC_AUTH_TOKEN` | only with `DISPATCH_ALLOW_MODEL_GATEWAY=1` | Otherwise the entrypoint stops (**start**). The model-gateway mode writes `/etc/claude-code`, so it does not work with a read-only root file system |
| set by the container runtime: `AWS_CONTAINER_CREDENTIALS_RELATIVE_URI`, `ECS_CONTAINER_METADATA_URI`, `ECS_CONTAINER_METADATA_URI_V4`, `ECS_AGENT_URI` | | The daemon removes them from its own environment and from every child's. PID 1 keeps them (root only) |

What the image sets itself and the platform must not override: `DISPATCH_AGENT_UID`,
`DISPATCH_AGENT_GID`, `DISPATCH_STATE_DIR`, `DISPATCH_AGENT_RUN_DIR`, `DISPATCH_SECRETS_FD` (the
entrypoint), `DISPATCH_WEB_DIST`, `PORT`, `SHELL`, `PATH`.

### What the box then reports

`GET <base path>/api/host-context` and every heartbeat: `base-path`, `os-tools-proxy`, `profile`,
`headless-v1`, `idle-info`, `gate-v2`, `inbox-v1`, `live-tools-v1`, and `privsep-v1` when the self-check
of that start passed. Box log: `daemon.start` with `tokenMode: "split"`, `privsep.prepare`,
`privsep.proof` with `guardOk: true, selfCheck: true`. A box that logs `selfCheck: false` names each
failed check in `failures`.

### Checked against the platform's provisioner (2026-11-12, its branch for privilege separation)

What that provisioner writes agrees with this contract in: the user, the seven dropped capabilities,
the four mount points and their paths, the two access points and their identities, IAM authorization
with transit encryption, `DISPATCH_PRIVSEP=1`, the migration flag and when it ends, two different
token values per task definition, the two readiness calls, and the inbound path (DNS service
discovery, no container beside the box's own). Where it differs, or where the image depends on
something neither side has measured on the real platform:

1. **The capability the platform requires for a business person.** It requires `profile` and
   `privsep-v1`. It does not require `gate-v2`. This image reports all three, so nothing fails; but a
   separated image without the default-deny gate would be admitted. The platform should require
   `gate-v2` too.
2. **The tokens are plain `environment` values**, not `secrets`. The image works with both. They are
   readable in the task definition by anyone who may describe it, and in the environment of PID 1.
3. **`readonlyRootFilesystem` is off unless the platform's switch is set.** The image works either
   way; with it off, the image's own files are protected only by their owner and mode (root, and the
   agent has no capability), which the proof covers. Turn the switch on after one clean start.
4. **ECS Exec is enabled on a box whose network is not locked.** See the row above: with a read-only
   root file system it does not work, and on a business person's box it is a root process outside the
   separation. The platform should turn it off when it turns the read-only switch on.
5. **No `ulimits`.** The design names `nofile` and `nproc` as the only per-task limits available. A
   workload can exhaust the task's processes or memory; the task then restarts. Stated, not protected.
6. **One token value arrives until a box is rebuilt.** The provisioner mints two values only when it
   registers a task definition. A box that the platform wakes from sleep, or that simply keeps
   running, keeps its old task definition and its one value. The image therefore keeps the
   compatibility switch ("The two tokens").
7. **A box that is rebuilt with `keep_image`** gets the NEW task definition (root, state volume,
   `DISPATCH_PRIVSEP=1`, two token values) with its OLD image. An image from before privilege
   separation ignores the variable and the state volume: its entrypoint, started as root, runs the
   daemon as uid 1000 after a `setpriv` step (it needs `SETUID` and `SETGID`, which remain), keeps
   its state in the home, and does not report `privsep-v1`. So such a box works for a developer and is
   refused for a business person, which is the intended fail-closed result. Not measured: that start
   on the real platform. The migration flag stays set for it, as it must.
8. **Which image a rebuild takes.** The provisioner of that branch takes the NEWEST image in the
   registry by push time. A pin by digest exists on another branch of the platform. Until the pin is
   what runs, every push of a box image to an environment's registry changes what the next rebuild,
   update or new workspace of that environment gets, and the update check names the pushed version.
9. **The proxy variables of a locked network and the daemon's own calls.** With `NODE_USE_ENV_PROXY=1`
   the daemon's calls to `OS_BASE_URL` follow `HTTPS_PROXY` / `HTTP_PROXY` too, unless `NO_PROXY`
   names that host. The provisioner's default `NO_PROXY` names only loopback. Either the proxy lets
   the platform's address through, or `NO_PROXY` must name it. Not measured; the box starts either
   way, but its company tools and its heartbeat depend on it.

### What the first start on the real platform must show

The design (hosted-privilege-separation.md, section 10) rests on seven assumptions about the platform
that the box checks ITSELF at every start, as the agent user. The stage engineer reads one log line,
`privsep.proof`: `guardOk: true`, `selfCheck: true`, `failures: []`, and then `privsep-v1` in
`GET <base path>/api/host-context`. A failed check is named in `failures`:

| # | Assumption | Names in `failures` when it does not hold |
| --- | --- | --- |
| 1 | The state root and its parent cannot be listed, read or written by the agent user | `state-parent`, `state-root`, `state-db`, `state-write` |
| 2 | The two tokens and the credential locators are in no environment the agent user can read | `env-clean`, `proc-environ-scan` |
| 3 | The daemon's environment, memory, open files and working directory cannot be read (nor the init process's environment) | `daemon-environ`, `init-environ`, `daemon-mem`, `daemon-fds`, `daemon-cwd` |
| 4 | The daemon cannot be signalled by the agent user | `signal-daemon` |
| 5 | `no_new_privs` is 1 and every capability set of a workload is empty | `no-new-privs`, `CapPrm-empty`, `CapEff-empty`, `CapAmb-empty`, `CapInh-empty`, `uid`, `no-root-group` |
| 6 | A set-uid program does not raise privilege | `setuid-su` |
| 7 | The agent run dir can be read and cannot be written by the agent user | `run-dir-read`, `run-dir-write` |

What the self-check cannot see. Measure each once, at the first start on the real platform:

| Assumption | What to measure | If it does not hold |
| --- | --- | --- |
| The runtime's default capability set holds `SETPCAP`, `SETUID`, `SETGID`, `CHOWN`, `DAC_OVERRIDE`, `FOWNER`, `KILL` for a container that starts as root | The log has `privilege separation is ON`, then `daemon.start`; `CapBnd` in `/proc/<daemon pid>/status` is `00000000000000eb` | `setpriv` fails: the task stops at start |
| A volume mounted at `/var/lib/dispatch/state` leaves `/var/lib/dispatch` as root, `0700` | No line `FATAL: /var/lib/dispatch must be owned by root`; assumption 1 above passes | The entrypoint stops |
| One task role authorizes both access points (IAM, transit encryption) | The task reaches RUNNING; a refused mount stops it with `ResourceInitializationError` | The task never starts |
| The state access point's enforced user lets the daemon (root in the box) create, write and lock its database | `daemon.start` is logged; a thread's history survives a restart of the task | The daemon stops when it opens the database |
| Task volumes at `/run/dispatch` and `/tmp` take the image's owner and mode (`/tmp`: `1777`) | A chat thread answers a turn; `stat -c '%a' /tmp` prints `1777` | The harnesses cannot write scratch files |
| A workload cannot learn the path of the task's credential endpoint | As uid 1000: the task metadata address without its identifier gives no credential path (assumption 2 covers the environments) | An agent can use the box's own role: its own two access points, nothing of another box |
| `fs.protected_symlinks` is 1 | `cat /proc/sys/fs/protected_symlinks` | A 0 matters only for `/tmp`, which the daemon does not trust |
| Claude Code reads its managed skills from `/etc/claude-code/.claude/skills` (the platform's connection skills) | As uid 1000: `claude --debug -p 'list your skills' 2>&1 \| grep 'Loading skills from'` prints `managed=/etc/claude-code/.claude/skills` ("Connection skills") | Threads do not get the platform's skills; nothing else changes |
| A workload cannot make a user namespace (the platform's default seccomp filter refuses it; the sysctl `user.max_user_namespaces` cannot be set on Fargate) | `unshare -Ur true` as uid 1000 must fail; the box log has no self-check failure `userns`; the capabilities include `privsep-v1` | A user namespace is NOT harmless: in one a workload mounts an empty folder over `/etc/claude-code` and a nested harness runs with no managed policy. The self-check fails, `privsep-v1` is not reported, and the platform gives the box no business person |
