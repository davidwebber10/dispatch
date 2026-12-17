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
- **Approval forms:** some servers ask before a call runs. Google's Gmail and Drive servers send
  "Allow claude-code to use search_threads?" (Allow once, Always allow this tool, Don't allow) on some
  calls, for example a Gmail search whose results hold items Google marks as external, or a Drive
  trash. The form comes back inside the call's answer, so it reaches the thread through the shared
  copy too. Claude Code passes it to Dispatch, and the call waits until Dispatch answers (before this,
  it waited forever). Dispatch answers by the thread's own rule for tool calls:
  - a thread that runs tools without asking, or one with smart approvals (its classifier already let
    the call run), answers "Allow once";
  - a call the person allowed in its permission card answers "Allow once", without a second card;
  - a thread that asks before each call shows the form as a card (also a smart thread whose model has
    no auto mode, and a smart thread during an "Allow this" wait);
  - a tool the thread's policy refuses gets "Don't allow", also a tool a shared viewer's turn may not use;
  - a Google form while two or more calls of that server are open: the form does not say which call it
    is about, so the rules below cover every open call. A call whose own permission card is still open
    has not run, so it is not counted.
    - If the thread's policy or a shared viewer's turn refuses any of them: "Don't allow".
    - A thread that runs tools without asking answers "Allow once". It would allow each of those calls
      by itself, so a card adds no protection (changed on 2026-12-16; before, every thread showed the
      card). One exception, in Claude Code threads: a call whose input has a `questions` list goes to
      the person in every thread, so the card stays while such a call is open and not yet asked about.
      After the person answers it, it runs, so it counts as open like any other call, with its answers.
    - Any other thread (it asks first, has smart approvals, or waits for an "Allow this" call): the
      person gets one card that lists the open calls and picks "Allow once" or "Don't allow". Turning
      the thread autonomous does not answer a card that is already open. In a host's automation run,
      where nobody watches, the card gets "Don't allow", as every card there does;
  - two calls of the tool with different inputs at once from another server, in a thread that asks:
    "Don't allow", since a card could not say which call it allows;
  - a card still open when the turn ends gets "Don't allow" (Claude and Codex);
  - a form for a tool with no call running gets "Don't allow". A call whose own permission card is
    still open has not run, so it is not counted.

  Known limits: the form does not name its call, so Dispatch matches it to the open calls of its
  server (Google) or its tool (other servers). A form whose call Dispatch never saw gets "Don't allow"
  (the call fails, it does not hang). Claude Code may hold a second call of one tool until the first
  ends; Dispatch cannot tell, so it counts that call as open.

  Google servers are matched by name, not by the form's words: the six Google rows (gmail,
  google-drive, google-docs, google-sheets, google-calendar, google-chat) and the same six Google
  connectors from claude.ai ("claude.ai Gmail", "claude.ai Google Drive", and so on). From these, any
  form with one choice that has an "allow once" value and a refusing value is an approval, for example
  Docs' "Allow this app to use update_doc for this file?" on a shared doc.

  When the company's own Google Workspace server passes Google's questions on, its forms follow the same
  rules. It is one row for all Google services, so two open calls of any of them (a Drive trash and a
  Gmail search) already count as two open calls for the rule above. The
  name alone is not trusted: the form counts only when the shared copy has passed a question on
  to the same running process, under that name, from the company's address (`integrations/google-rows.ts`, kept
  as a digest because this repository is public). A row with that name and another address, a server with that name that a thread runs by
  itself, and a per-thread copy (`DISPATCH_SHARED_INTEGRATIONS=0`) follow the rule for every other
  server. A new address needs a new digest.

  An answer goes back only to the connection that asked. When the row was replaced or changed, its shared
  copy started again, or someone signed in to a row with the same address (such rows can share one account)
  while a card was open, Dispatch does not send the answer: the thread gets an error and must call the
  tool again, after the sign-in is complete. While the row is off, the call fails as any call to it does. This is true for every shared
  integration.

  Codex threads follow the same rules (without the `questions` exception), but no form reaches a Codex thread through the shared copy
  today. Codex (checked with codex-cli 0.177.4) speaks the new question flow (MCP 2026-07-28) only
  behind a flag that is under development and off, and Dispatch does not turn it on. Google then
  refuses the call ("This action requires user confirmation, which this client does not support"): the
  thread gets that error at once, and nothing hangs. Use a Claude Code thread for a call that needs a
  confirmation.

  Dispatch never picks "Always allow". From any other server, a form is an approval only when it is
  exactly one required choice with an "allow once" value, a refusing value, and a title that names the
  tool. Any other form is declined at once, with a notice in the thread. The log keeps only the form's
  structure, never its text. Each answer is a timestamped line in the daemon log. A server that sends its own
  `elicitation/create` request to the shared copy still gets "method not found" (a line in the row's log).
  A confirmation question for a call whose thread did not say it can show one is a tool error that says so,
  never a blank result.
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
  `connections`), with gateway names written `data.guide`. Claude Code and Codex put MCP
  instructions into the model's context (measured); OpenCode and Grok also get the text in their
  system prompt.
- **OS down is not "no tools".** `initialize` is answered locally, `tools/list` answers from the
  last list the box saw, and a call returns a plain `os_unreachable` error. The thread gets one
  notice line; the daemon retries the connections fetch in the background. One call that OS does
  not answer in 110 s is not an outage: it returns `tool_timeout` and nothing else changes
  (docs/hosted.md "How long one company tool call may take").
- OS's `systemPrompt` is appended to every thread's system prompt, with one line that names the
  company-system servers. `needsConsent`, `profile` and reachability are at
  `GET /api/os/connections` (owner); `POST /api/os/connections/refresh` asks OS again;
  `GET /api/os/tools` is OS's tool list (with each tool's `server` and `tool`).
