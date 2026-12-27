# Integrations

**Settings → Integrations** holds MCP servers you add once and every agent thread gets:

- **Remote** — a URL plus optional headers and sign-in settings. Dispatch runs it through
  `npx -y mcp-remote@0.14.3 <url> --header <Name>:<value>` (the version is pinned in `packages/core/src/integrations/launcher.ts`).
  The daemon runs ONE shared copy of each remote integration for every thread (see "One shared copy" below).
- **Local command** — a command, args and optional env, run as a stdio MCP server, one per thread.

## How a thread gets them

- **Every harness:** Claude Code, Codex, Grok, OpenCode and Antigravity threads, CLI and structured alike.
- **At thread start.** Dispatch reads the enabled integrations each time it starts a thread's
  CLI (new, resume, relaunch). Adding, removing or toggling one applies to the next start,
  not to a thread that is already running.
- **Added to your own MCP config, never replacing it.** Each harness gets them through its
  per-thread injection:

  | Harness     | How the servers arrive                                                            |
  | ----------- | --------------------------------------------------------------------------------- |
  | Claude Code | `--mcp-config <per-thread file>`, without `--strict-mcp-config`                    |
  | Codex       | `-c mcp_servers.<name>.*` overrides (CLI) or the thread `config` (structured)      |
  | Grok        | a per-thread plugin (`GROK_HOME` for CLI threads, `--plugin-dir` for structured)   |
  | Antigravity | `.agents/mcp_config.json` in the thread's `--add-dir` folder                         |
  | OpenCode    | the per-thread config file named by `OPENCODE_CONFIG`                              |

## Secrets: `${NAME}`

Put a secret in an integration as a reference, never as the value:

```
Authorization=Bearer ${LINEAR_API_KEY}     # a remote header
GITHUB_TOKEN=${GITHUB_PAT}                 # an env value (remote or local)
```

- **Where a ref works:** a remote **header value** or an **env value**. `NAME` is letters,
  digits and `_`, not starting with a digit.
- **Where it does not:** the URL, the command, or the args. Those land on a command line,
  so Dispatch never resolves a ref there.
- **Where the value comes from:** when the server starts, Dispatch reads `NAME` from Doppler
  — the project/config connected in **Settings → Secrets**, if Doppler is connected and on.
  If Doppler does not have it, the server's own environment is the fallback. Codex hands MCP
  servers only a short default environment, so under Codex keep the secret in Doppler.
- **If it can't be found:** the server does not start, and the CLI's MCP log gets one line
  that names the ref and the Doppler project/config (never a value), for example
  `dispatch integration "linear": cannot resolve ${LINEAR_API_KEY}: not set in Doppler (acme/dev) or the environment`.
- **Where the value goes:** only into the MCP server process's environment. It is never in
  a command line (an EDR agent can log every process's argv), a config file, `dispatch.db`,
  a log line, or the agent's own shell environment.
- **Where the server's stderr goes:** to a log file, never to the CLI. The CLI keeps MCP
  stderr in its own logs, and a server can print a value in forms no filter can catch (an
  object dump with escapes, a 1–3 character value). Every thread runs its own copy of the
  server, and each copy writes its own file,
  `~/.dispatch/logs/integrations/<name>.<pid>.log` (`<pid>` is the launcher's), so no file
  is shared. The folder is `0700` and the file `0600`; at about 1 MiB it rotates once to
  `<name>.<pid>.log.1`. The log redacts the verbatim and JSON-escaped forms of values of
  4+ characters, but it can still hold other encodings of a value, which is why it is `0600`.
- **Log retention:** each time a server starts, Dispatch prunes that integration's logs. It
  never touches the log of a launcher that is still running. Of the finished ones, it keeps
  the 5 newest and deletes the rest, and it deletes any finished one older than 7 days. It
  also sets kept files to `0600` and deletes the single shared `<name>.log` of earlier builds.
- **What the CLI's MCP log gets:** fixed lines only. Nothing on a normal run;
  `dispatch integration "<name>": exited with code N; its stderr is in <path>` when the
  server fails; and the lines for a missing ref, a spawn error (its code only), or a bad value.
- **Bad values:** the launcher refuses to start a server when a value has a NUL byte (or a
  CR/LF, in a header).
- **Literal values keep today's path.** An env value without a ref goes to the harness
  exactly as before (the per-thread config file for Claude Code; for a Codex CLI thread that
  path is a `-c` flag on its command line). A literal header value is always on the
  `mcp-remote` command line. So write every secret as `${NAME}`, never as a literal.

How it works: an integration with a ref runs as
`node dist/integrations/launcher.js --secrets-dir <dir> --spec <base64 JSON>`. The spec holds
the templates only: the URL, command, args, headers, and the env entries that contain a ref.
Base64 is an encoding, not a protection, so nothing secret goes into it. The launcher
resolves each ref, then starts the real server with the values in that server's
environment. For a remote server the header template stays literal on the `mcp-remote`
command line, and `mcp-remote` fills in `${NAME}` from its environment.

An integration without refs runs exactly as it did before. A Doppler change takes effect
the next time the server starts. The launcher is part of the built daemon (`dist/`); under
`pnpm dev` (tsx) integrations keep their plain, unresolved spec.

## One shared copy of each remote integration

Before, every thread (and Chat, and Talk) ran its own `npx mcp-remote` pair for each remote row. Now
the daemon runs one `mcp-remote` per enabled remote row and every thread talks to it through the
daemon (`packages/core/src/integrations/shared-proxy.ts`):

```
thread CLI --loopback HTTP + thread key (or the stdio bridge)--> POST /api/integrations/mcp/<name>
           --stdio JSON-RPC--> one mcp-remote per row --> the remote server
```

- **No extra process per thread where the harness allows it.** Claude Code, the Codex CLI, Codex
  Pretty and OpenCode get a loopback HTTP entry with the thread key as a reference. Grok, the Codex
  CLI view and Chat run `dist/os/os-mcp-bridge.js` (about 50 MB) with `DISPATCH_MCP_PATH`.
- **Who may call the route:** a thread key, a role run, and a Chat key (a Chat turn, a report turn
  that can resume a full turn after a usage limit, Talk's tool runner), made directly on this machine
  (a loopback peer, a loopback Host, and no header that a proxy such as `tailscale serve` adds). The
  owner's browser and a caller with no key get 403. A turned-off or removed row is 404. Which servers
  a process gets is its own tools file; the route is not a boundary between processes of one OS user,
  which can read `mcp-remote`'s token files anyway (the guards here target mistakes, not an attacker).
- **Bounds:** at most 32 messages in one batch, and at most 256 requests held for one row at once
  (also while the row starts). A known limit: a request whose caller went away keeps its place until
  the server answers (at most 2 minutes for a tool call, see below).
- **A thread with no key of its own** (a CLI coordinator) keeps its own per-thread copy, as before.
- **The daemon answers each thread's `initialize`** from the shared session's answer, maps the
  JSON-RPC ids, and passes `notifications/tools/list_changed` on through the route's event stream
  (GET with `Accept: text/event-stream`). A harness that loads new tools while it runs (Claude Code,
  OpenCode) gets a row's tools as soon as it connects or signs in; Codex gets them at its next start.
- **When it starts and stops:** at the first use, and again after it stopped. A change to the row
  (settings, on/off, remove) stops the copy; the next use starts it with the new settings. The
  daemon stops every copy when it stops.
- **Its stderr** goes to `~/.dispatch/logs/integrations/<name>-shared.<child pid>.log`, one file per
  start (0600, redacted, rotated and pruned like the per-thread logs: the 5 newest finished runs stay).
  The daemon adds one timestamped `[dispatch]` line per request and per answer: the daemon id, the
  method and tool name, the caller (thread id) with its own JSON-RPC id, and how long the answer took.
  A caller that hangs up before its answer, and an answer that nothing waits for, get a line too.
  Arguments and results are never logged.
- **Limits of one request:** a tool call may take up to 2 minutes (`DISPATCH_INTEGRATION_CALL_TIMEOUT_MS`
  in the daemon's environment changes it); other requests 3 minutes. A tool call with no answer by then
  returns an error to the thread that says the call may still finish on the server, and the daemon
  sends the server `notifications/cancelled` for it. The
  route takes the large JSON body cap, as a per-thread server had no cap. The stdio bridge posts with
  `node:http`, which has no deadline of its own (Node's `fetch` gives up after five minutes).
- **The way back:** set `DISPATCH_SHARED_INTEGRATIONS=0` in the daemon's environment and restart it.
  Every thread then runs its own copy again, as before this change. Sign in still works then: it signs in and starts
  no shared copy after it.
- **Not passed on:** a thread's `notifications/cancelled` (the request runs to its end), server
  requests other than `ping` and `roots/list` (the daemon declares no client capability), and resource
  subscriptions, prompt and resource change notices and log messages. A thread's `initialize` answer
  names only what is passed on, with the protocol version the shared session agreed with the server.
- **Questions from a server:** some servers ask before a call runs, for example Google's "Allow this app to
  use update_doc for this file?" on a shared doc. Any server may ask: Dispatch keeps no list of servers. The
  question reaches the thread through the shared copy too, in Claude Code and in Codex, and the call waits
  until Dispatch answers. For a plain approval (one choice with an "allow once" and a refusing value, or a
  yes/no with no fields), in this order:
  - a tool the thread's policy refuses, or that a shared viewer's turn may not use, gets "Don't allow". When
    Dispatch does not know the tool, one refused open call of that server is enough;
  - a call the person allowed on its own permission card gets "Allow once", without a second card;
  - an "Always allow" rule of that server and tool (Settings, Integrations) answers "Allow once";
  - a thread that runs tools without asking answers "Allow once", but only when Dispatch knows which tool the
    question is about and its open calls are the same call. With two different open calls of that tool, or
    with no known tool, the person gets the card. A Claude Code thread with smart approvals counts as such a
    thread (its classifier already let the call run), except when its model has no auto mode or an "Allow this"
    is waiting for its call. A Codex thread with smart approvals shows the card;
  - every other thread, and every Chat turn, shows the card: Allow once, Always allow, Don't allow.

  A question that asks for values is never answered with values nobody typed: unless the policy refuses the
  tool, the card shows its fields. A question Dispatch cannot draw (a URL, more than 12 fields, or a field
  that is not text, a number, a yes/no or one choice) is not shown, and the call may fail. A card nobody
  answers in 30 minutes, or that is still open when its turn ends, gets a no.

  **Which call a question is about.** The question does not name its call, so Dispatch looks at the open calls
  of that server (a call whose own permission card is still open has not run, so it does not count):
  1. the title names a tool, and a call of exactly that tool is open: that tool;
  2. the title names a tool, and exactly one open tool has that name behind a one-word prefix: that tool. A
     server in front of several services names its tools `slides_update_presentation` or `docs_update_doc`,
     but passes on Google's question, which says `update_presentation` or `update_doc`. When two open tools
     end with that name, Dispatch cannot tell, also when one prefix is longer (`reply` with `gmail_reply` and
     `drive_add_comment_reply` open);
  3. only one tool of that server is open: that tool, whatever the title says;
  4. otherwise Dispatch does not know the tool. The card lists the open calls, and "Always allow" on it
     covers only questions of that server whose tool Dispatch does not know.

  Codex's permission request does not name its call, so a request can fit several open calls. Dispatch does not guess
  which of them waits: all of them count, for the policy too. When the tool depends on which of them waits, Dispatch
  does not know the tool. The person then gets the card, no "Always allow" rule answers it, and "Always allow" on it
  allows the call once and saves no rule. A request waits only for calls of its own turn.

  Sometimes Dispatch does not know what a waiting request is for:
  - the request is of another turn, or it fits no call that runs in this turn;
  - the request is stale: a turn of its agent started while it waited (any turn, not only its own), a call it may be for
    started again, or the one call it is for ended. Codex can use a turn ID or a call ID again, and a message that came
    twice looks the same.

  Until the person answers that request, or it is dropped with its turn, Dispatch answers no question of that agent with
  yes. The policy may refuse a question, else the person gets the card. "Always allow" on a question that came in this
  time allows the call once and saves no rule. A card that came before keeps its normal "Always allow". While a request
  is stale, no request takes a call out of the open ones. When the title names one open tool, the policy checks the calls
  of that tool only, so the person can get a card for a question that a rule on another open tool would refuse.

  In a Codex thread the same is true when the title fits two or more open tools, also when it names none of them: as
  the exact or the short name, with any number of the full stops at the end left off (`send_message` with
  `gmail_send_message` open, `reply` with `gmail_reply` and `drive_add_comment_reply` open, or `send_message..` with
  `send_message.` and `gmail_send_message.` open). A server in front of several services may mean any of them.

  A tool with no open call is never the answer, also when the title names it. The policy, the card and an
  "Always allow" rule always use the open call's own name. These rules are the same for every server: a title
  can only pick one of that server's own open calls.

  Dispatch never sends a server an "always" answer: "Always allow" is Dispatch's own rule. The log keeps only
  the question's structure, never its text. Each answer is a timestamped line in the daemon log. A
  confirmation question for a call whose thread did not say it can show one is a tool error that says so,
  never a blank result. A server that sends its own `elicitation/create` request to the shared copy still
  gets "method not found" (a line in the row's log).

  Questions in a result are part of MCP 2026-07-28. For a thread that speaks an older version and can show a form,
  Dispatch adds the fields of that version to the thread's tool calls, but only when the server supports it: the server
  names 2026-07-28 in its `server/discover` answer (asked once per shared copy at the first such call; a "no" is asked
  again after 10 minutes). Every other server gets the call as the thread sent it, with the version it agreed to.

  An answer goes back only to the connection that asked. When the row was replaced or changed, its shared
  copy started again, or someone signed in to a row with the same address (such rows can share one account)
  while a card was open, Dispatch does not send the answer: the thread gets an error and must call the
  tool again, after the sign-in is complete. While the row is off, the call fails as any call to it does. This is true for every shared
  integration.
- **Its environment** is the daemon's, without the daemon's own credentials (the same rule as every
  process the daemon starts). A `${NAME}` that Doppler does not have falls back to that environment.

## Sign-in for a remote integration

A remote row can carry sign-in settings. Set them when you add the row (**Sign-in settings…**) or
later on its page:

| Setting | What it does | mcp-remote flag |
| --- | --- | --- |
| Signs in with OAuth | The row signs in with a browser. Threads never start that sign-in. | none (Dispatch's own) |
| Client ID | Your own OAuth client, for a server without dynamic client registration. | `--static-oauth-client-info` |
| Client secret | Only a `${NAME}` reference to a secret in Doppler; a typed-in value is refused. | inside the client info |
| Scopes | The scope request, as one line separated by spaces. A change asks for a new sign-in. | `--static-oauth-client-metadata` |
| Callback port | A fixed port for the redirect URI registered on your client (`http://localhost:PORT/oauth/callback`). | the argument after the URL |
| Hidden tools | Tool names (or `*` patterns) threads never get. Nothing is hidden unless you list it. | `--ignore-tool`, and the daemon also filters |

- **The client secret** never sits on a command line or in a file: the client info JSON on the
  command line holds `${NAME}`, the daemon resolves `NAME` from Doppler (else its own environment)
  into the `mcp-remote` process environment, and `mcp-remote` fills it in. A value with a quote, a
  backslash or a control character is refused, because `mcp-remote` puts it into JSON text.
- **Sign in.** The button on an OAuth row's page runs `mcp-remote` once, with a browser on the
  computer that runs Dispatch and a 5-minute wait. When it connects, the normal shared copy starts
  with the new sign-in.
- **Sign in with your own client ID.** `mcp-remote` starts a sign-in only when the server answers
  401. Some servers (Google's Workspace servers, for one) answer `initialize` and `tools/list`
  without a sign-in and ask for one only at a tool call, so that run would save nothing. On a row
  with OAuth on and a client ID, Sign in therefore runs the sign-in in the daemon:
  - It reads the server's OAuth protected-resource metadata (`/.well-known/oauth-protected-resource`
    plus the URL path first, then the root). The resource it names must be this server. Then it
    reads the authorization server's metadata (RFC 8414, then OpenID Connect discovery), whose
    issuer must be the one named.
  - It opens the browser with PKCE (S256) and a state on `mcp-remote`'s own callback address
    (`http://localhost:PORT/oauth/callback`, PORT the callback port or `mcp-remote`'s default for
    the URL). For Google it also asks for offline access and a new consent, so a refresh token
    comes back.
  - It trades the code for a token with the client secret (in the body when the server takes
    `client_secret_post`, else Basic) and writes the token to `mcp-remote`'s token file, only the
    fields `mcp-remote` reads. The normal copy then starts signed in and refreshes the token itself.
  - A server with no protected-resource metadata (a 4xx or a redirect at both addresses) gets the
    `mcp-remote` run instead. Metadata that cannot be reached (no answer, a 5xx, 408 or 429, a body
    that never ends) is a try-again message, not that fallback. A document without a resource that
    is this server's is refused.
  - It refuses a server that answers a plain GET with 200 while its sign-in server is on another
    host: `mcp-remote` 0.14.3 then skips the metadata and would send token refreshes to the
    server's own host. A server that does not answer that GET is refused too, and so is one whose
    GET redirects to another origin or more than five times (`mcp-remote` would follow those, and
    Dispatch cannot tell what it would see). The row's headers never go to another origin.
  - Known limit: at each start `mcp-remote` trusts what the server's own discovery says about its
    sign-in server. Dispatch checks it once, at sign-in.
- **Where a sign-in lands.** Both ways write `mcp-remote`'s own folder (`~/.mcp-auth/mcp-remote-v1/`,
  or `MCP_REMOTE_CONFIG_DIR`), named by the MD5 of the URL and the header templates, so an earlier
  sign-in for the same URL is reused. A row that pins its scopes and a token with no record of the
  scopes it asked for (a sign-in from before the pin) counts as "scopes changed", and Sign in
  removes such a token before the `mcp-remote` run, which would otherwise keep it.
- **The shared copy never opens a browser.** Its `PATH` starts with a folder whose `open` does
  nothing. An OAuth row with no usable sign-in (no token file, an expired token with no refresh token,
  or changed scopes, by the same rule `mcp-remote` uses) does not start at all. When the server asks
  for a new sign-in while the copy runs (a refresh failed, or access was taken back), the daemon
  stops the copy and marks the row; it does not start it again until a newer sign-in is saved.
- **Scopes not pinned:** `mcp-remote` then also compares the stored scope request with the scope the
  server hints at, which Dispatch cannot see before a start. The card can say signed in until the
  first start, which then stops with "The server asked for a new sign-in". Pin the scopes to avoid it.
- **What a thread sees then:** the server stays, with no tools, and its instructions tell the agent
  to ask the person to sign in. A tool call returns the same text.
- **What the card shows:** connected (with the tool count), needs sign-in (and why), signing in, or
  not connected (with the reason and the log path); the time of the last sign-in or token refresh;
  and the last start with its result. The list shows a problem on the row itself.
- **Known limits.** The browser opens on the computer that runs the daemon, so a sign-in from a phone
  needs that computer. On Linux, `mcp-remote` opens its own bundled `xdg-open`, so the no-browser
  folder does not apply there; the stop on a sign-in request still does. Under privilege separation the
  shared copy runs as the agent user, like every child of the daemon, so it reads that user's
  sign-in folder; where shared sign-ins live on such a box is not designed yet.
- Per-thread copies (a thread with no key, or `DISPATCH_SHARED_INTEGRATIONS=0`) get the same flags.
  An OAuth row with no usable sign-in is left out of them, and an OAuth row that is in them runs
  through the launcher with the no-browser folder first on its `PATH`, so on macOS they cannot open
  browser tabs either. On Linux and WSL such a copy can still open one when its sign-in is refused
  (the bundled opener ignores `PATH`); the shared copy is the fix there. A row's own literal `MCP_REMOTE_CONFIG_DIR` or `HOME` decides where its sign-in is read.

## Check

Dispatch checks a row by itself, with no thread involved, so the card says how the row is before a
thread fails on it (`integrations/probe.ts`, `integrations/health.ts`, `SharedIntegrations.check`).

- **When.** At once when a row is added, turned on, or gets new sign-in settings; for every row that
  is on when Settings > Integrations opens (`POST /api/integrations/check`, at most about 25 s); and
  with **Retry** or **Check now** on a row (`POST /api/integrations/:id/check`).
- **A remote row with a usable sign-in** is checked through its shared copy: the copy starts (or is
  already up) and the card gets its tool count. A sign-in the server no longer takes shows as
  "Needs sign-in".
- **A remote row with OAuth on and no usable sign-in** shows "Needs sign-in" at once, with no request.
- **Any other remote row** gets one bare MCP `initialize` POST to its URL, with its own headers (their
  `${NAME}` values resolved) and never a token. Nothing from it is stored.
  - A **401** (or a 403 with a Bearer challenge) means a sign-in. When the challenge names
    `resource_metadata`, or the server publishes protected-resource metadata, or the row has no key
    header, Dispatch turns **Signs in with OAuth** on for the row and the card shows **Sign in**. A
    401 for a row that sends a key header (`Authorization`, `X-API-Key`, `API-Key`) and publishes no
    OAuth details is "the server refused the key", not a sign-in.
  - **No answer** (a name not found, a refused connection, a timeout, a bad certificate) is
    "Can't connect" with the reason and **Retry**. No `mcp-remote` starts.
  - **Any other answer** starts the shared copy, as a thread's first use would. When `mcp-remote` then
    asks for a sign-in (the "Please authorize" marker) and no token was ever saved, the card says
    "It is not signed in yet" and the row is marked OAuth too.
- **A local command row** is started once the way a thread starts it (the daemon environment without
  its credentials, plus the row's values), asked for `initialize` and `tools/list`, and stopped with
  its whole process group. The card says "Connected · N tools" or "Can't connect" with the reason. A
  command that downloads itself (`npx -y …`) can take a while the first time; the check waits up to
  60 s.
- **Before this (until 4.26.0)** the shared copy started only when a thread used the row, and the card
  showed Sign in only for a row with the OAuth switch on. A row added without the switch showed
  "Not started yet" until a thread's tool call failed; only then did the card offer Sign in.

## Running threads

A thread's set of MCP servers is fixed when its process starts: each harness reads it from the
config Dispatch writes at spawn. So a row added (or turned on) later is not in a running thread's
set. `integrations/live-servers.ts` decides, per running thread, what happens instead. Each harness
says what it can do through `LiveServerSupport.addServers`.

| Harness and view | A row added while the thread runs | A row that was there, signed in later |
| --- | --- | --- |
| Claude Code, Pretty | Added now with the stream-json control request `mcp_set_servers` (verified on 2.1.345). The entry is the stdio bridge with no key value: it inherits `DISPATCH_AUTH` from the CLI. | The shared route sends `notifications/tools/list_changed` (as before this change). Whether the harness reloads on it was not checked live here. |
| Claude Code terminal, Codex (both views), Grok, OpenCode, Antigravity | After a restart. The add sheet names these threads and restarts the idle ones with one tap. | `notifications/tools/list_changed`, where the harness reloads on it; otherwise after a restart. |
| Chat | Its next turn: Chat reads the servers at each turn. | Its next turn. |

- Codex's app-server has `config/mcpServer/reload`, but it reloads `config.toml` from disk, and
  Dispatch gives a Codex thread its servers in the thread's own config, so it does not apply.
- The add answer (`POST /api/integrations`, and `PATCH` that turns a row on) carries
  `live: { updated, needRestart }` for the owner's page. A thread key that adds a row gets the row
  as before.

## Company tools on a hosted box (one server per system)

A box that POLYWOOD OS provisions (`OS_BASE_URL` + `OS_BOX_TOKEN`) asks OS
`GET /api/dispatch/connections` for the person's tools. When the answer has `osTools: {url}`,
the daemon reads OS's tool list (`tools/list`, each tool's `system`) and every agent thread gets
ONE MCP server PER SYSTEM that has a tool for the person (`os/os-servers.ts`):

| Gateway tool | Server | Tool in the thread | Claude Code name |
| --- | --- | --- | --- |
| `acumatica_get_customer` | `acumatica` | `get_customer` | `mcp__acumatica__get_customer` |
| `google_drive_search_files` | `google-drive` | `search_files` | `mcp__google-drive__search_files` |
| `data_query`, `display_chart` | `data`, `display` | `query`, `chart` | `mcp__data__query` |
| `os_list_connections` | `connections` | `list` | `mcp__connections__list` |

```
thread CLI --HTTP (or the stdio bridge), thread key--> POST /api/os/mcp/<system> (loopback only)
           --box token, owner, thread id, x-dispatch-systems: <system>, gateway tool name--> osTools.url
```

- **The box maps the names.** The route drops the system prefix in `tools/list`, puts it back in
  `tools/call`, and sends `x-dispatch-systems` per server, so OS needs no change. Results,
  `structuredContent` and markers pass through unchanged.
- **The box token never reaches a thread.** A thread sends its own key; only the daemon adds
  `x-dispatch-box-token`, `x-dispatch-owner`, `x-dispatch-thread-id` and `x-dispatch-turn-source`
  (who started the thread's current turn, `docs/headless-api.md` section 8). The route refuses any
  caller that is not a thread key on a loopback address; on a box with `thread-keys-v1` the key must
  also come from a process of its own thread.
- **No extra process where the harness allows it.** Claude Code, the Codex CLI, Codex Pretty and
  OpenCode get a loopback HTTP entry with the key as a reference (`Bearer ${DISPATCH_AUTH}`,
  `bearer_token_env_var`, `{env:DISPATCH_AUTH}`; Codex Pretty: the literal over its pipe). Grok and
  the Codex CLI view (key file) run `dist/os/os-mcp-bridge.js` once per system (about 50 MB each).
- **Which systems.** A system with a tool in OS's list, minus one that still needs consent. A
  running thread keeps the servers it started with; a new thread gets the new set. A server the
  person already has keeps its name; the OS one becomes `os-<name>`.
- **Instructions.** OS's `initialize` instructions ride the `data` server only (else
  `connections`), with gateway names written `data.guide`. Codex puts a server's instructions
  whole into the model's context (measured with 20,000 characters, 0.167 and 0.179). Claude Code
  cuts them at 4,096 characters and adds `… [truncated]` (measured 2026-12-21 by capturing the model
  request, 2.1.322 and 2.1.353, stdio and HTTP; it cuts a tool's description at the same length, and
  not a parameter's). So a Claude Code thread gets the whole text in its system prompt (the prompt
  file; 60,000 characters arrive whole), and its `data` server then answers `initialize` with one
  line, so the first 4,096 characters are not in the context twice. OpenCode, Grok and Antigravity
  (not measured) get the text in their system prompt and on the server.
  The prompt copy is the box's last copy of the text, taken when the thread's process starts: the
  box asks the gateway again when the connections answer changes, when `refresh` is called, and
  behind a spawn when its copy is older than 5 minutes. The server copy is asked for when the
  process starts. So a date or a connection state in the gateway's text can be older in the prompt
  copy: the first thread after a quiet time gets the copy from before it. A thread that starts
  before the box has its first copy gets no prompt copy; its server then carries the text.
- **OS down is not "no tools".** `initialize` is answered locally, `tools/list` answers from the
  last list the box saw, and a call returns a plain `os_unreachable` error. The thread gets one
  notice line; the daemon retries the connections fetch in the background. One call that OS does
  not answer in 110 s is not an outage: it returns `tool_timeout` and nothing else changes
  (docs/hosted.md "How long one company tool call may take").
- OS's `systemPrompt` is appended to every thread's system prompt, with one line that names the
  company-system servers. `needsConsent`, `profile` and reachability are at
  `GET /api/os/connections` (owner); `POST /api/os/connections/refresh` asks OS again;
  `GET /api/os/tools` is OS's tool list (with each tool's `server` and `tool`).
