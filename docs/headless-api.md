# Headless API (`headless-v1`)

The contract for a chat view that runs OUTSIDE this web client (for example a page in the host
platform, "OS") and drives a hosted Dispatch daemon as an API. Dispatch itself is unchanged: the same
daemon serves its own web client (the developer's "native" window) and this API.

Every example below was captured from a running daemon (4.6.0, hosted mode, base path `/dispatch`, a
stub OS, a scripted `claude`). Ids, times and paths are from that run; long values are cut with `…`.

## 0. Ground rules

- **Origin and auth.** The view calls the daemon on the SAME origin, through the router, under the
  base path (`/dispatch/api/...`). The router adds the box token (`x-dispatch-box-token`); the browser
  sends no token. Every HTTP route and every WebSocket below needs it; a socket without it gets
  `HTTP 401 {"error":"unauthorized"}`. All paths below are relative to `/dispatch`.
- **Capability check.** `GET /api/host-context` lists `headless-v1` in `capabilities` when this
  contract holds. Do not drive a box without it. For a business person also require `gate-v2`
  (section 9): an image without it has the older gate.
- **One spelling per path.** Send every path exactly as this page writes it: lower case, single
  slashes, no trailing slash, no `.` or `..` segment, and escape only what must be escaped
  (`encodeURIComponent` of a parameter is right). Any other spelling gets
  `400 {"error":"bad_path", ...}` before anything else reads the request; a different case of a
  route word gets `404`. A router in front of the box must pass the path on unchanged.
- **Errors.** A refusal is JSON `{ "error": "<plain sentence>", ... }`. The business gate adds
  `code: "not_available_in_profile"` and `rule` (section 9). A file route that refuses a path adds
  `code: "path_refused"` and `reason` (`system`, `outside`, `daemon`, `harness`, `hardlink`).
- **Writes that start work** (`POST .../terminals`, `POST .../message`, `POST .../permission`) accept a
  request from the owner (box token) or a browser; a credential-free program is refused.

## 1. Version, profile and capabilities

`GET /api/host-context`

```json
{"profile":"business","hosted":true,"osBaseUrl":"http://127.0.0.1:48812","ownerEmail":"person@example.com",
 "capabilities":["base-path","os-tools-proxy","profile","headless-v1","idle-info","gate-v2","inbox-v1","live-tools-v1","subagents-v1","codex-signout-v1","host-identity-v1","apns-v1","notify-v1","chat-client-id","chat-after-page","access-prove-v1","apns-from-v1","turn-source-v1","company-claude-v1","privsep-v1","thread-keys-v1"]}
```

| Capability | Meaning |
| --- | --- |
| `base-path` | Served under `DISPATCH_BASE_PATH`. |
| `os-tools-proxy` | Company tools reach OS only through the daemon; the box token never reaches a thread. (Name kept for OS; since 2026-11-11 each system is its own MCP server.) |
| `profile` | The business gate (section 9) follows OS's live profile. |
| `headless-v1` | This document, including `GET /api/chats`. |
| `idle-info` | The heartbeat reports `automations` and a real `lastActivityAt` (`docs/hosted.md`). |
| `gate-v2` | The business gate decides from the route that matched, with default deny (section 9); a path has one spelling; the file routes serve the person's own folders only. |
| `inbox-v1` | The Inbox routes of section 11 exist. A view that shows the Inbox checks for it first. |
| `live-tools-v1` | A running thread learns of a changed tool list: `POST /api/os/connections/refresh` is the platform's signal, and a system that is not connected has a `connect` tool (`docs/hosted.md`, "Live tool changes"). |
| `subagents-v1` | A thread's subagents: lifecycle frames, routed Codex sub-threads, the routes of section 12. |
| `codex-signout-v1` | The person signs the box's own Codex login out: `DELETE /api/accounts/codex/cli` → `{"signedIn":false}`; `409 {"error":"A Codex thread is working. Stop it or wait until it ends, then sign out."}` while a Codex thread works. Every Codex chat thread ends (it starts again, signed out, on its next message), `codex logout` runs as the agent, and that login's usage figures are forgotten. Owner only (never a thread key). Claude: `DELETE /api/claude-auth` → `{"authenticated":false}` once `claude auth logout` ran. |
| `host-identity-v1` | A new thread may carry a host identity: `origin: {"kind":"host","hostName":"…","assistantName":"…"}` in the create body, or on an automation run (section 13). |
| `apns-v1` | Notifications to the Dispatch iPhone app through Apple's push service (APNs): the key routes and the device routes of section 14 exist, and every notification also goes to each registered iPhone. Not reported while the profile is `business` (that profile refuses the APNs routes). |
| `notify-v1` | The `notify` thread tool and `POST /api/terminals/:terminalId/notify` (section 14). |
| `chat-client-id` | `POST /api/endless/send` takes `clientId`, and a second send with the same id inside 10 minutes starts no turn (section 14). |
| `chat-after-page` | `GET /api/endless/messages` takes `after=<i>`: the rows after row i, oldest first, with `hasMoreAfter` (the newer page of a window that `around` opened). |
| `access-prove-v1` | `POST /api/access/prove` (section 14): with no credential, the daemon proves that it knows a device's cookie, so a native app checks an address before it sends the cookie over plain http. |
| `apns-from-v1` | Each APNs notification carries `dispatch.from`, the tag of the receiving device's pairing, and its `thread-id` and collapse id start with the tag (section 14, "The APNs notification"). Not reported while the profile is `business`, as `apns-v1`. |
| `company-claude-v1` | Reported only while no managed Claude Code file forces the person's own login (on a hosted box: while the platform grants a company Claude model and `subscriptions.claude` is `false`). A Claude Code thread may run on a company model the platform grants (`modelAccess` in the broker answer). `POST …/terminals` takes `config.modelSource` (`company` or `subscription`); a model that is not granted gets `403 {"error":"This model is not available to you."}`. `GET /api/chats` reports `modelSource`. The thread's Messages traffic goes through the daemon's loopback relay with its own key (`docs/hosted.md`, "Company models"). |
| `privsep-v1` | Only when THIS START proved privilege separation (`docs/hosted-privilege-separation.md`): absent on a box that runs as one user. Require it for a business person. |
| `turn-source-v1` | Only with `privsep-v1` (a fact of this start). Every call the box makes to the platform for a thread carries `x-dispatch-turn-source` (section 8, "Who started the turn"). |
| `memory-guard-v1` | Only while the memory guard runs (the host set `DISPATCH_MEMORY_GUARD=1`; `docs/hosted.md`, "Memory guard"). A command that fills the box's memory is stopped before the box stops answering, and the heartbeat carries `"memory":{"limitMb":4096,"usedMb":184,"peakMb":3575,"kills":9,"lastKillAt":"2026-12-23T16:09:19.017Z"}` (captured): `usedMb` is the working set (no file cache), `peakMb` the highest since the last heartbeat the platform accepted, `kills` the count since the daemon started, `lastKillAt` null before the first. A box without the guard sends no `memory`. |
| `thread-keys-v1` | Only when THIS START binds thread keys to their thread (`docs/hosted-privilege-separation.md` section 6): a key read out of another thread's process gets `403 key_not_bound`. Needs `privsep-v1`, `SYS_PTRACE` added in the task definition, the workload filter of the image (no `ptrace`, `process_vm_readv/writev` or `pidfd_getfd` between workloads) non-dumpable workloads (no `/proc/<pid>/mem`, `environ` or `fd/` between workloads) and no exec window (the image's dynamic loader is `0711`, so the kernel starts every dynamically linked program non-dumpable), each proven at start. Box-wide: a thread whose key cannot be bound to it alone (Codex) sends `user-unbound` instead of `user`. Without it, `x-dispatch-thread-id` (and so `x-dispatch-turn-source`) can be the identity of another live thread of the same box. |

`automations-safe` is NOT advertised: a business person may not start automations (section 9).

## 2. All chat threads in one call

`GET /api/chats` (added for this contract). Every plain chat thread of every live project: not
archived, an agent harness (`claude-code`, `codex`, `grok`, `opencode`, `antigravity`) on the chat transport, no
role, runner or agent type. Newest activity first.

```json
{"chats":[{"id":"4831e4ef-aba8-4725-89e5-3f036413e53a","title":"there","projectId":"c9ff2a05-8e9c-440f-ad68-f28db2123ccd",
  "projectName":"Chats","harness":"claude-code","status":"needs_input",
  "lastActivityAt":"2026-11-12T04:27:56.941Z","createdAt":"2026-11-12T04:23:51.119Z","model":null,"modelSource":null}]}
```

`status` is one of `working`, `needs_input`, `error`, `idle` (every other internal value, such as
`waiting` or `done` after a restart, is `idle`). Live changes arrive on the events socket (section 6);
read this list again on `terminal:created`, `terminal:removed` and `session:tabs-changed`.

## 3. Projects and a new chat

A chat lives in a project (a folder). The view needs no project picker:

1. `GET /api/sessions` lists projects (`id`, `name`, `workingDir`, …). Find yours by `name`.
2. If it is not there, `POST /api/sessions` `{"name":"Chats"}` makes it. A name alone makes
   `~/projects/<name>`; `{"name":"Reports","workingDir":"~/reports"}` takes a `~` path.

```text
POST /api/sessions {"name":"Chats"}                         -> 201
{"id":"c9ff2a05-…","name":"Chats","workingDir":"/home/dispatch/projects/Chats","status":"waiting",…}
```

3. `POST /api/sessions/:projectId/terminals` `{"type":"claude-code","config":{"transport":"structured"}}`

```json
{"id":"4831e4ef-…","sessionId":"c9ff2a05-…","type":"claude-code","label":"Claude Code","status":"waiting",
 "config":{"transport":"structured","approvals":"smart","spawnDepth":0,
           "toolsAvailable":["shopify","acumatica","google-drive","data","display","connections","dispatch","plugin-previews"]},…}
```

For a business person the daemon forces `transport: "structured"` and `approvals: "smart"`. Optional
`config.model` picks a model. `label` is the title; the daemon names an untitled thread from its first
message (`title` in `/api/chats`, `label` on the thread).

With `company-claude-v1`: a Claude Code thread may run on a company model. Optional
`config.modelSource` is `company` or `subscription`; the daemon saves the source it decided in
`config.modelSource` (`docs/hosted.md`, "Company models"). A company model that is not granted gets
`403 {"error":"This model is not available to you."}`. The `model` of a company thread is not fixed:
each time its process starts again it becomes the platform's current company Claude model of its
family (`default` when that is one, else the first of the family in `models`), and `GET /api/chats`
reports the new id (`docs/hosted.md`, "A company thread follows the platform's order"). A person's
own switch of such a thread gets `409 {"error":"You cannot change the model of this thread. Start a
new thread to use another model."}`.

## 4. Send, stop, rename, archive

| Action | Request | Answer |
| --- | --- | --- |
| Send a message | `POST /api/terminals/:id/message` `{"text":"…","source":"user"}` | `204` |
| Send images | same, `{"content":[{"type":"text","text":"…"},{"type":"image","source":{"type":"base64","media_type":"image/png","data":"…"}}],"source":"user"}` | `204` |
| Stop the turn | `POST /api/terminals/:id/interrupt` | `204`; `409` when no live chat process |
| Rename | `PATCH /api/terminals/:id` `{"label":"Order questions"}` | `200` the thread |
| Archive | `DELETE /api/terminals/:id` | `204` (the thread leaves `/api/chats`) |
| Archived list | `GET /api/sessions/:projectId/terminals/archived` | `200` list |
| Restore | `POST /api/terminals/:id/restore` | `200` |

`source: "user"` marks the person's own words (the heartbeat's activity, the thread namer). Send an
`Idempotency-Key` header to retry a send safely: the copy answers `200 {"duplicate":true}` and is not
delivered twice; a copy while the first is in flight gets `409 {"error":"in_flight"}`. A message sent
while a turn runs is queued by the harness as the next turn. There is no hard delete.

**Files.** `POST /api/sessions/:projectId/files/inbox` (multipart, field `file`, 50 MB at most):

```json
{"ok":true,"path":".dispatch/inbox/1794457729794-7dpxzvt7-sample.csv","absolutePath":"/home/dispatch/projects/Chats/.dispatch/inbox/…-sample.csv"}
```

The web client then sends an image as an `image` block (above) and any other file as a line
`Attached file: <path>` in the message text; the model reads it from the project folder.

## 5. The chat stream: `WS /api/terminals/:id/structured-ws?journal=1[&after=<seq>][&tail=<n>][&window=<n>]`

There is no subscribe message: connecting IS the subscription to that one thread. Open one socket per
visible thread. Connecting also starts a thread whose process a restart ended (with its history).

`window=<n>` (1 to 200): the first journal frame holds the newest `n` items. Ask for a small window
for a fast first paint, then read the items above it with the journal route below. `tail=<n>` then
bounds only the replay of a thread that has no journal yet. Without `window`, `tail` sets both. A
daemon from before this parameter ignores it and sends `tail` items.

**First frames, in this order**

1. `{"type":"system","subtype":"status","status":"idle","turnOpen":false,"generation":…,"sequence":0,"at":"…","activity":null}`
2. History:
   - `{"type":"journal","reset":true,"after":null,"items":[{"seq":26,"kind":"tool","at":"…","payload":{…}},…],"firstSeq":1,"lastSeq":29,"hasMore":true}`
     (with `after=<seq>`: `reset:false` and only the items after it), or
   - `{"type":"system","subtype":"inactive"}` when the thread has nothing yet (read history over REST).
3. Optional `{"type":"system","subtype":"model","model":"claude-fake"}`.
4. A pending approval, if any: `{"type":"permission","pending":{…}}` (below).

Ignore a replay tail of `{"type":"assistant","message":{"content":[]…}}` and `{"type":"result","subtype":"backfill"}`:
they only settle an older client's spinner.

**Live frames** (captured)

| Frame | What it is |
| --- | --- |
| `{"type":"user","message":{"role":"user","content":[{"type":"text","text":"Hello there"}]},"meta":{"source":"user"},"seq":1}` | the person's message, echoed |
| `{"type":"system","subtype":"status","status":"working","turnOpen":true,"sequence":1,"activity":"Working…",…}` | status; `turnOpen` is the "working" flag. Statuses: `working`, `needs_input`, `idle`, `error`, `done` |
| `{"type":"stream_event","uuid":"ev-…","event":{"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Streamed "}}}` | text delta (also `message_start`, `content_block_start`/`stop`, `message_stop`; thinking: `delta.type:"thinking_delta"`) |
| `{"type":"assistant","message":{"id":"msg_st1","content":[{"type":"thinking","thinking":"…"},{"type":"text","text":"Streamed answer."}],"usage":{…}},"seq":5}` | the whole assistant message (replaces the deltas of the same `message.id`) |
| `{"type":"assistant","message":{"content":[{"type":"tool_use","id":"toolu_s","name":"mcp__shopify__search_orders","input":{"query":"this week"}}]},"seq":8}` | a tool call |
| `{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"toolu_s","is_error":false,"content":[{"type":"text","text":"{\"orders\":[…]}"}]}]},"seq":9}` | its result |
| `{"type":"result","subtype":"success","is_error":false,"result":"ok","num_turns":3,"usage":{"input_tokens":12,"output_tokens":8},"seq":11}` | turn end, with usage |
| `{"type":"result","is_error":true,"subtype":"process_exit","result":"Process exited (1): …"}` | the process died mid-turn |
| `{"type":"system","subtype":"dispatch_notice","level":"warning","message":"Company tools are not reachable right now. …"}` | a plain notice for the person |

**Company tool names.** Each company system is its own MCP server: `mcp__<server>__<tool>`, for
example `mcp__acumatica__search_sales_orders`, `mcp__data__query`, `mcp__display__chart`,
`mcp__connections__list`. A tool result whose JSON text has `"error":"not_connected"` carries
`label` and `connect_url`: show a Connect card. Display markers such as `[[chart:<id>]]` arrive
byte for byte in the tool result and in the assistant text.

**Approvals** (a thread on `smart`: routine work runs; the rest asks or is blocked)

- A request: `{"type":"system","subtype":"status","status":"needs_input","activity":"Needs approval: Bash",…}` then
  `{"type":"permission","pending":{"requestId":"req-ask-3","toolName":"Bash","input":{"command":"rm -rf ./build"},"toolUseId":"toolu_ask"}}`.
  Answer: `POST /api/terminals/:id/permission` `{"requestId":"req-ask-3","decision":"allow"}` or
  `{"requestId":"…","decision":"deny","message":"Not now"}` → `204` (`404` when it is gone). Then
  `{"type":"permission","pending":null}` clears the card on every viewer. A question tool
  (`AskUserQuestion`) carries `questions`; answer with `decision:"allow","answers":{…}`.
  `GET /api/terminals/:id/permission` reads the pending one (or `null`).
- A blocked action (the harness refused it by itself): `{"type":"system","subtype":"permission_blocked","block":{"id":"toolu_block","toolName":"Bash","title":"Wants to run a command","detail":"git push --force origin main","reason":"[Git Destructive] force push to main","at":…}}`.
  "Allow this": `POST /api/terminals/:id/blocked/<block.id>` `{"decision":"allow"}` (or `"keep"`) → `204`;
  the stream then shows `{"type":"system","subtype":"permission_blocked_resolved","id":"toolu_block","decision":"allow"}` and a
  line from Dispatch that asks the model to run the action again (`[Dispatch] The action that was blocked (…) may run once. …`).
  The allowance is held by the daemon, for that one call: it answers the retry of exactly that call itself, and
  anything else the model asks for in the meantime arrives as an ordinary approval request. No sentence in the
  conversation allows anything, and only this request (the person's, through the router) sets the allowance.
  If it could not be set, a `dispatch_notice` says so. `GET /api/terminals/:id/approvals` → `{"mode":"smart","blocked":[…],"pending":{…}|null}`.
- `control_request` / `control_response` frames are the harness's own protocol: ignore them.

**Ordering, reconnect, restart.** Frames arrive in order on one socket. Each finished item has a
`seq` (per thread, increasing; an item may be sent again with the SAME `seq` when the harness
updates it: replace by `seq`). Keep the newest `seq` you rendered. After a socket drop, reconnect with
`?journal=1&after=<seq>`: the journal frame then holds only newer items, so nothing repeats. After a
daemon restart the same works: the journal is on disk; the status frame's `generation` changes, and
`sequence` restarts at 0 (status frames are ordered by `generation`, then `sequence`). Stream deltas
are not in the journal: a turn cut by a drop shows when its `assistant` item lands. Older history:
`GET /api/terminals/:id/journal?before=<seq>&limit=<n>` (or `after=<seq>`) →
`{"items":[{"seq":27,"kind":"assistant","at":"…","payload":{…}}],"firstSeq":1,"lastSeq":29,"hasMore":true}`.

**Harness context is not the person.** A harness puts its own text in user-role items: Claude Code
`<system-reminder>` and `<local-command-caveat>`; Codex `<environment_context>`, `<user_instructions>`,
the AGENTS.md block (`# AGENTS.md instructions for …`) and `<turn_aborted>`. An item that holds only
such text has `kind: "context"`, and its payload (and the live frame) carries `isMeta: true` and
`dispatch_context: true`. Never show it as the person's message, never take a title from it, and do
not count it as unread. When the person's own message has such a block appended, the journal keeps
only the person's words. A slash command and its output (`<command-name>`, `<local-command-stdout>`)
stay `kind: "notice"`: a short marker, not the person's words.

## 6. The events socket: `WS /api/events`

One per page, all projects. No subscription; send the text `ping` to get `{"type":"pong"}`. Frames
captured: `terminal:created` (`terminal`), `terminal:removed`, `terminal:status`
(`{"terminalId":"…","status":"working","threadStatus":"working","activity":"Working…","turnOpen":true,…}`),
`session:status`, `session:tabs-changed`, `thread:prompt`, `thread:turn` (ms, tokens, outcome),
`thread:tool`, `thread:spawned` (`toolsAvailable`), `usage-limits`, `os:connections` (the state of
section 8), `analytics-dirty`. Unknown types: ignore.

## 7. Claude sign-in and usage

| Step | Request | Answer |
| --- | --- | --- |
| Status | `GET /api/claude-auth` | `{"authenticated":false,"session":null,"method":"claude-auth-login","account":null}` |
| Start | `POST /api/claude-auth/login` | `{"id":"…","status":"awaiting_code","url":"https://claude.com/cai/oauth/authorize?…&login_hint=person%40example.com","error":null}` |
| Show | open `url` in a new tab; the person copies the code (`<code>#<state>`) | |
| Submit | `POST /api/claude-auth/login/code` `{"code":"abc123#state"}` | `{"status":"complete",…}` |
| Wrong code | same | `200` with `status:"awaiting_code"` and a plain `error` ("That is not the whole code. …"); the person pastes again |
| Attempt gone | same | `400 {"error":"no login in progress","code":"no_session"}`: start again |
| Cancel / sign out | `POST /api/claude-auth/login/cancel` → `204`; `DELETE /api/claude-auth` | |
| Signed in | `GET /api/claude-auth` | `{"authenticated":true,…,"account":{"email":"person@example.com","plan":"max","orgName":null}}` |

Usage and limits: `GET /api/usage-limits/summary` →
`{"type":"usage-limits","at":…,"warnPercent":80,"providers":[…],"paused":[…]}` (the same object as the
`usage-limits` event; `providers` holds each account's windows once a thread reported them).
`POST /api/usage-limits/refresh` asks now. Per thread: `GET /api/usage-limits?terminalId=<id>`.

## 8. Company connections and tools

- `GET /api/os/connections` → `{"hosted":true,"reachable":true,"profile":"business","entitled":[…],"osToolsEnabled":true,"needsConsent":[{"system":"zendesk","label":"Zendesk","connectUrl":"…"}],"servers":[],"capabilities":[…]}`.
- `POST /api/os/connections/refresh` asks OS now (after the person connected a system).
- `GET /api/os/tools` → `{"enabled":true,"reachable":true,"tools":[{"name":"acumatica_search_sales_orders","server":"acumatica","tool":"search_sales_orders","system":"acumatica","description":"…","readOnly":null},…]}`.
  `server`/`tool` is how a thread sees it. The built-in `data` and `display` systems need no
  connection. The gateway's instructions ride the `data` server (tool names written `data.guide`,
  `display.chart`); a Claude Code thread gets them in its system prompt instead, because Claude Code
  cuts a server's instructions at 4,096 characters (docs/integrations.md).

**A system the person has not connected yet** (2026-11-12). The gateway lists it with ONE tool,
`<system>_connect`; the thread gets a server for it as for any other system, with the one tool
`connect` (`mcp__google__connect`). When a request needs that system, the agent calls `connect`; the
result is OS's own text (the Connect card: `"error":"not_connected"`, `label`, `connect_url`) and one
more text block from the box with what happens next. When the person has connected the system, the
gateway lists the real tools and no `connect`.

**A running thread gets the new tools** without a restart where its harness allows it: the box sends
MCP `notifications/tools/list_changed` for that system (below). The box learns of the change from:

| Source | When |
| --- | --- |
| A fast re-check after a `connect` call | at once, then every 5 s for 5 minutes, that system only; ends at the first change |
| `POST /api/os/connections/refresh` | **the platform's signal**: call it (through the router, with the box token) when the person finished a Connect flow; every running thread with that system's server gets list_changed at once |
| The OS poll | every 60 s, when OS's answer changes |
| The `refresh` tool of the `connections` server | the agent calls it (the `connect` result tells it to, when the tools do not come) |

| Harness (version measured) | Running thread after the person connects | Evidence (2026-11-12, real CLI, stub model, no real model) |
| --- | --- | --- |
| Claude Code 2.1.322 | **yes, live** (HTTP and stdio) | after list_changed it asks `tools/list` again; the new tool is in its tool list on the next model request and is called. Also end to end through the daemon route with the fast re-check |
| OpenCode 1.18.34 | **yes, live** (HTTP and stdio) | the same. The image's 1.19.5 was not run |
| Codex 0.167.0 | **no: a new thread is needed** | it opens no event stream, ignores list_changed (also on stdio), keeps the old list on the next turn, and `config/mcpServer/reload` does not change a loaded thread. Its `connect` result says so and tells the agent to ask the person to send the request again in a new thread |
| Grok | not measured: treated as "a new thread is needed" | |

A system that appears mid-thread (the person was just granted it) gets no new server in a running
thread: servers are fixed when the thread starts. It reaches new threads only. For Codex, a thread that
is resumed after the app-server unloaded it (`thread/unsubscribe`, `thread_unload_delay_secs`, then
`thread/resume`) also gets the new tools with its history: measured, not wired into Dispatch.

The view can offer "Send again in a new thread" when a Codex thread's tool result or text says so.

**How a thread receives list_changed.** Each company server is the daemon route
`/api/os/mcp/<system>` (streamable HTTP). `initialize` always declares `capabilities.tools.listChanged:
true` (a harness subscribes only then). `GET` with `Accept: text/event-stream` and the thread's key opens
the server-to-client event stream; each change is one event
`event: message` / `data: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}`, and a
comment line every 25 s keeps it open. A `GET` without that header still answers `405`. A harness on the
stdio bridge (`os-mcp-bridge.js`) gets the same notification on stdout: the bridge opens the stream after
`initialize` and opens it again (with one list_changed) after a daemon restart.

### Who started the turn: `x-dispatch-turn-source` (capability `turn-source-v1`)

Every request the box sends to the platform for a thread (the company-tools endpoint, the export
download after a tool result, the company-model relay) carries, next to `x-dispatch-thread-id`, the
header `x-dispatch-turn-source`: who started the turn that the thread runs at that moment. The daemon
sets it from its own record. A thread cannot set it: the daemon builds the outgoing headers itself and
forwards none of the thread's, and `source: "user"` in a message body counts only with the owner's
credential (a thread key that sends it gets `403 identity_mismatch`).

| Value | The turn was started by |
| --- | --- |
| `user` | the person: `POST /api/terminals/:id/message` with `"source":"user"` and the owner's credential (the router on the person's behalf), or the person typing a line into a CLI thread |
| `user-unbound` | the same, in a thread whose key is not bound to that thread alone (today every Codex thread): another thread of the box could act as it. Not trusted |
| `thread:<id>` | another thread's key (`message_thread`, `message_agent`, a worker's message to its overseer); `<id>` is the sender's thread id. Developer profile only: under the business profile a thread key cannot message a thread |
| `chat` | Chat's key |
| `viewer` | a person the thread is shared with, not the owner |
| `mcp` | the owner's credential with `"source":"mcp"`: the host relays a message that an MCP client sent in the person's name. Not the person: ask before every write of that turn |
| `automation` | any turn of a thread created with `origin.kind = "automation"` (section 13), whoever wrote |
| `system` | anything else: the daemon's own sends (notices, watches, recaps, a resume after a usage limit, a queued task), a turn the harness began by itself (a finished subagent, a background task), a thread the daemon has no record for (for example after a restart), an owner message without `"source":"user"` |

How a turn is followed: each message that can start a turn is recorded as pending with its source. When
the thread starts a turn (its status becomes `working`), the turn takes every pending entry and is the
least trusted of them (`user` only when every one is `user`); with none pending it is `system` (the
harness started it by itself). A pending entry that no turn took within a minute is dropped. A message
while a turn runs can only lower that turn; another thread's message also stays pending for the next
turn, the person's does not (a later turn that nobody started must not count as theirs; when the
person's message does run as a turn of its own, that turn is `system` and the host asks again). A
question or an approval mid-turn does not end the turn. So a turn is `user` only when it started within
a minute of the person's own send and took nothing else.

**What the host should do.** A grant that skips the person's confirmation ("always allow" this tool in
this thread) applies to a call only when ALL of these hold:

1. the call carries `x-dispatch-turn-source: user`;
2. the box reports `privsep-v1` (without it a workload can be the daemon's own user, and nothing the
   daemon records can be trusted);
3. the box reports `thread-keys-v1` (without it a thread of the same box can present another live
   thread's key, and so that thread's id and turn source).

A Codex thread's own turns arrive as `user-unbound`: its key is not bound to that thread alone (every
Codex Pretty thread runs in one process, and the CLI view keeps its key in a file every workload can
read). Treat `user-unbound` like any other value that is not `user`: ask again.

`user` comes only from the owner's credential (the box token from the router) or from the owner typing
into a terminal; on a box with `privsep-v1` the box gate refuses every request from inside the box that
has no key, with or without the box token, so a workload cannot send a message as the owner.

Every other value, a missing header (an older image) or a missing capability asks again or refuses,
whatever the thread's own history.

What `user` does NOT prove. It says who started the turn, not what the agent read during it. A file
another thread planted in the shared home or project runs, or is read, inside the person's turn as the
person's thread: instructions (`CLAUDE.md`, skills, memory files), hooks the harness loads, git hooks
(`.git/hooks`), the start files of a shell (`~/.bashrc`, `~/.profile`), a package script. All threads of
a box are one user in the file system. Treat that as a residual risk of any grant: scope "always allow"
to read-only or reversible tools where it matters.

## 9. What the business profile allows and refuses (capability `gate-v2`)

`403 {"error":"<plain sentence>","code":"not_available_in_profile","rule":"<id>"}`. Hide these controls
for a business person.

**Default deny.** Every route and every WebSocket of the daemon has one row in one table
(`packages/core/src/profile/business-routes.ts`): allowed, refused, or allowed for some bodies. The
decision is made by the route that matched the request, not by the text of the URL, so no spelling of
a path changes it. A route with no row answers `rule: "unclassified"`. A `GET` is not allowed just
because it is a `GET`: a read of a secret or of the machine is refused too.

What this contract needs is allowed: sections 1 to 8 and 11, and the file routes inside the person's project.

| Rule | Refused request |
| --- | --- |
| `thread.create` | a `shell` or `browser` thread; a CLI thread (`transport:"pty"`); a thread with `role`, `runner`, `agentType`, `roleAuthority`, `autonomy:"autonomous"`, approvals other than `smart`; `queued:true` |
| `thread.not-chat` | a message, an approval answer, "Allow this", restart, restore, continue, model, effort, account or compact for a thread that is not a chat thread (a shell, a CLI thread, an agent, a runner made earlier). Stop, interrupt and archive stay allowed. Its `structured-ws` socket answers `403` |
| `thread.transport.cli`, `thread.pty-input`, `thread.pty-output` | switching to the CLI; typing into a terminal; reading a terminal's scrollback; the terminal WebSockets |
| `thread.approvals`, `thread.autonomy` | approvals other than `smart`; the autonomous dial |
| `thread.config`, `thread.branch`, `thread.start-queued` | `PATCH /api/terminals/:id` with a config of the forms above; branching a thread; starting a queued agent |
| `project.folder`, `project.relaunch` | `POST /api/sessions` with a `workingDir` outside `~/projects` (send a name alone); `POST /api/sessions/:id/relaunch` |
| `automation.create`, `automation.update`, `automation.run`, `role.enable`, `coordinator.create`, `watch.create` | everything that creates, changes, enables or runs an automation, a role, a coordinator or a watch |
| `chat` | the "Chat" (Endless) routes, except reading its state: its turns run with every tool allowed |
| `worktree.create`, `review.diff`, `files.browse`, `files.reveal` | worktrees; the diff review routes; the folder browser of the machine |
| `plugin.*`, `skill.install`, `skill.enable`, `integration.*`, `setup.install` | adding, enabling, updating or exporting a plugin, a skill or a tool connection; installing a CLI |
| `secrets`, `settings`, `devices`, `analytics`, `control-plane` | Doppler secrets (also reading a value); the machine's settings (`PUT`); device sign-in; analytics; the decision ledger (`POST`) |
| `inbox.secret` | the value of a `secret` drop in the Inbox (section 11) |
| `agent-key` | any request that carries a thread's or a plugin's own key, except the few an agent needs: its company tools (`/api/os/mcp/:system`), its own status and hook events, who it is, the project and thread lists, and its Inbox files. A key cannot start or message a thread, answer an approval, change approvals or add a tool |
| `unclassified` | a route that has no row in the table |

Files: every file route checks its path against the person's folders (`code: "path_refused"`). A business
person gets the project the request names, which must be a folder of `~/projects`; never a folder that
configures an agent program (`.claude`, `.codex`, `.git`, `.mcp.json`, …) and never `/proc` and the like.

Automations for a business person: list (`GET /api/agents/schedules`, `GET /api/agents/runs`),
cancel a run and delete a schedule; never create, change, enable or run one. A run of a harness other
than Claude Code starts with every approval skipped, and a Claude Code run waits for an approval with no
limit, so this stays refused until every run can use `smart` approvals and end itself on a blocked action (no capability `automations-safe` yet). Under the business profile the
daemon also refuses to START anything but a chat thread, whatever asked for it.

## 10. Idle information (capability `idle-info`, for OS, not the view)

The heartbeat (`POST <OS>/api/dispatch/heartbeat`, every 30 s) carries, captured:

```json
"automations":{"enabled":1,"nextRunAt":"2026-11-13T09:00:00.000Z","kinds":{"schedules":1,"pluginJobs":0,"parkedThreads":0}},
"lastActivityAt":"2026-11-12T04:29:28.302Z"
```

Four beats in a row with no action kept the same `lastActivityAt`. What is counted and what moves
`lastActivityAt` is in `docs/hosted.md` ("Idle info"). A schedule that falls due while the box sleeps
runs once on the first tick after the next start.

## 11. The Inbox (drops a thread hands the person)

The bundled plugin with the MCP tool `mcp__plugin-previews__preview` is the **Inbox**: a thread puts
files, tables, images, links, commands and text there for the person. Plugin id `previews`, server id
`plugin-previews`, tool `preview`: clients match on these ids, so they stay. On a hosted box the names a
person reads say Inbox: the server's `serverInfo.title` is `Inbox`, the tool's `title` and
`annotations.title` are `Put in Inbox` (a local install shows neither).

The examples below were captured from a daemon build with a fake harness (`tests/routes/inbox.test.ts`,
`INBOX_CAPTURE=<file>`): the drops were made by the real Inbox MCP server under a thread's key, then
read as the owner. Every route works the same for the developer and the business profile, except
the secret (below).

**The tool's input** (`tools/list`, abridged): `kind` (`command`, `link`, `code`, `secret`, `steps`,
`diff`, `table`, `doc`, `text`, `images`, `files`; default inferred), `paths` (files of the thread's
project: png, jpg, gif, webp, svg, pdf, html, md, txt, csv, json; up to 20), `text` (up to 64 KB),
`commands`, `cwd`, `url` (`link`), `language` (`code`), `steps` (`[{text, command?}]`, up to 30),
`title`, `note`. The checks are in `packages/plugins/previews/mcp/kinds.mjs`.

**Where a drop is stored.** One document `preview:<dropId>` of the plugin `previews` in the daemon's
database (`plugin_data`). Each file is a file reference (`plugin_files`) with a copy made when it was
posted: `<data dir>/plugin-files/previews/<fileId><ext>` (25 MB at most; a bigger file is served from
the project, with every check of the path policy). A secret's value is removed 24 hours after it was posted.

| Route | Answer |
| --- | --- |
| `GET /api/inbox` | the drops, newest first. Query: `threadId`, `projectId`, `unread=1`, `limit` (default 200, at most 1000), `before=<createdAt>` (the next page). `{drops, hasMore, unread}`; `unread` counts every drop |
| `GET /api/inbox/unread` | `{total, byThread, byProject}` |
| `GET /api/inbox/drops/:dropId` | `{drop}`; `404` when it is gone |
| `GET /api/inbox/drops/:dropId/files/:fileId` | the bytes of a file THAT DROP lists, by its id |
| `POST /api/inbox/drops/:dropId/read` | marks it read: `{drop}` |
| `POST /api/inbox/read` | marks every unread drop read; body `{}`, `{"threadId":"…"}` or `{"projectId":"…"}`: `{marked}` |
| `DELETE /api/inbox/drops/:dropId` | `204`; the drop, its file references and their copies go |
| `GET /api/inbox/drops/:dropId/secret` | developer only: `{value}` of a `secret` drop on this explicit request (`410` after its 24 hours). Business: `403` rule `inbox.secret` |

Only the owner (the box token through the router, or the owner's page) may call them; a thread's or a
plugin's key gets `403`. No capability names these routes: on an older box `GET /api/inbox` is not a
route and answers an error, so a view can hide the Inbox there. Under the business profile they are classified in the route table (section 9):
all allowed except the secret.

`GET /api/inbox?limit=2`, captured:

```json
{"drops":[
  {"id":"8988068e-e422-453c-bd92-1ce021e98d55","threadId":"T1","threadTitle":"Sales by region","projectId":"P1","projectName":"Reports",
   "title":"example.com","note":"The shared report.","kind":"link","createdAt":"2026-11-12T14:27:24.249Z","read":false,"readAt":null,
   "files":[],"text":"https://example.com/report","url":"https://example.com/report"},
  {"id":"bd86fc3e-b94b-47a7-839d-904f5c2113b2","threadId":"T1","threadTitle":"Sales by region","projectId":"P1","projectName":"Reports",
   "title":"API token","note":"For the import.","kind":"secret","createdAt":"2026-11-12T14:27:24.244Z","read":false,"readAt":null,
   "files":[],"text":null,"secret":{"present":true,"expired":false}}],
 "hasMore":true,"unread":4}
```

`GET /api/inbox/drops/c1ebff7f-…` (a `table` drop with one file):

```json
{"drop":{"id":"c1ebff7f-affc-4fc9-81a5-5f29536e973c","threadId":"T1","threadTitle":"Sales by region","projectId":"P1","projectName":"Reports",
 "title":"Sales by region","note":"This week, from the order system.","kind":"table","createdAt":"2026-11-12T14:27:24.215Z","read":false,"readAt":null,
 "files":[{"id":"64bc0b11-5841-4f91-894c-c68db44000de","name":"sales.csv","size":32,"type":"text/csv",
           "url":"/api/inbox/drops/c1ebff7f-affc-4fc9-81a5-5f29536e973c/files/64bc0b11-5841-4f91-894c-c68db44000de"}],
 "text":null}}
```

A drop's fields: `kind` null means "infer the look" (images only: pictures; one file: that file;
else text). By kind: `text` (the text to show or copy; null for a `secret`, always), `url` (`link`),
`commands` and `cwd` (`command`), `language` (`code`), `steps` (`steps`), `secret: {present, expired}`
(`secret`). A file `url` starts with `/api/`: put the base path (`/dispatch`) in front.

The file, captured:

```text
GET /api/inbox/drops/c1ebff7f-…/files/64bc0b11-…   -> 200
content-type: text/csv
content-disposition: attachment; filename="sales.csv"; filename*=UTF-8''sales.csv
x-content-type-options: nosniff
content-security-policy: sandbox; default-src 'none'
cache-control: private, max-age=300

region,total
North,120
South,95
```

File rules: only a file the drop lists, by id; never a path (another drop's file id, an unknown id or a
path-like id: `404`, or `400 bad_path`). Every file goes out with `nosniff` and `attachment`. HTML, SVG
and other markup go out as `application/octet-stream`, so no file a thread made runs as a page; an
`<img>` of a png, jpg, gif or webp still works (fetch the bytes and show them). A file that has no copy
is checked against the project's folder and the path policy at each request (a file that became a link
out of the project is refused).

The other answers, captured: `GET /api/inbox/unread` → `{"total":4,"byThread":{"T1":4},"byProject":{"P1":4}}`;
`POST /api/inbox/drops/c1ebff7f-…/read` → `{"drop":{…,"read":true,"readAt":"2026-11-12T14:27:24.260Z",…}}`;
`POST /api/inbox/read` `{"threadId":"T1"}` → `{"marked":3}`; `DELETE /api/inbox/drops/8988068e-…` → `204`;
business `GET /api/inbox/drops/bd86fc3e-…/secret` →
`403 {"error":"A secret that a thread handed you is not shown in your workspace.","code":"not_available_in_profile","rule":"inbox.secret"}`.

**A secret drop.** A list or drop answer never carries the value: the view shows that a secret exists
(`secret.present`) or that it expired. For a business person the value is not shown at all, also not
through the plugin's own data routes (`GET /api/plugins/previews/data…` answers `text: null,
redacted: true` for a secret under the business profile). The developer gets it on an explicit
request for that one drop (`…/secret`, `Cache-Control: no-store`).

**The value goes after 24 hours, on the daemon.** No timer: each read, list or write of the Inbox (these
routes and the plugin's data routes) first removes the value of every secret drop older than 24 hours
from the store (`text: null, expired: true`; the drop stays) and sends a `plugin:data` frame for it.

**A thread key and the plugin's data routes.** `/api/plugins/previews/data…` with a thread's key (a role
run's too) reaches the drops that thread wrote and nothing else: the list leaves out every other drop, a
read of another drop answers `404`, and a write or delete of a drop that another thread, the owner or the
plugin wrote answers `403 {"error":"not_your_item","message":"A thread changes its own Inbox items only."}`.
The daemon stamps the writer, `terminalId` and `sessionId` of a drop from the key, on create and on update.
The owner, the plugin's own key and the web client reach every drop. Past 1800 drops, a new drop removes
the oldest read drops (with their files) down to 1500; an unread drop stays.

**Events.** On the events socket (section 6) each new drop, each read mark and each delete is one frame,
captured: `{"type":"plugin:data","id":"previews","key":"preview:c1ebff7f-affc-4fc9-81a5-5f29536e973c"}`
(a new or changed drop: read `GET /api/inbox/drops/<id>`) and
`{"type":"plugin:data","id":"previews","key":"preview:8988068e-…","deleted":true}`. Ignore frames of another plugin id.

**Not now (an option for later).** An agent cannot make a file available to the person without the
Inbox plugin (when the plugin is disabled or absent, the `preview` tool is not there). A daemon tool that
registers a file of the thread's project as a drop would close that.

## 12. Subagents (capability `subagents-v1`)

A subagent is an agent that the thread's main agent (or another subagent) starts: a Claude Code
`Agent`/`Task` call, or a Codex sub-thread (`spawn_agent`). Its id is the `Agent` call's `tool_use.id`
(Claude) or the sub-thread id (Codex, `agentThreadId`).

**Frames.** Every frame a subagent makes carries `parent_tool_use_id: <its id>`, for both harnesses (a
Codex sub-thread's frames are translated like the main thread's and tagged). A subagent's own turn end is
a `result` with `parent_tool_use_id`: it is not the thread's turn end (no "Done" line). Each state change
is one frame, kept in the journal as a `notice`:

```json
{"type":"system","subtype":"subagent","id":"toolu_fake001","parentId":null,"harness":"claude-code",
 "title":"Count files A","kind":"general-purpose","prompt":"…","model":"claude-haiku-5-5",
 "state":"done","startedAt":1700000000000,"endedAt":1700000002337,"tokens":11573,"steps":1,
 "result":"`ls a` lists 2 entries.","background":true,"callId":"toolu_fake001","nativeId":"a0000000000000001"}
```

`state`: `starting`, `working`, `needs_input`, `failed`, `stopped`, `done`, `lost` (no frame of it for 30 min while the main turn was over). Optional: `effort`, `usage`
(`{input, output}`), `error`. `nativeId`: Claude's own agent id; Codex: the agent path (`/root/<task>`).

**Approvals and questions.** A subagent's gated call or question is the thread's pending, like the main
agent's, with `agentId` set (`GET …/permission`, the `permission` frame); answer it with the same
`POST …/permission`. A Codex sub-thread's request runs through the same rules as the main thread's:
the thread's tool policy, then the person (or auto-allow). When two requests come together they are
shown one at a time; while one waits behind another, `POST …/permission` must name its `requestId`, and only
the request in front can be answered.

**Status.** The thread stays `working` while a subagent runs, also when the main turn ended (a Claude
background agent, a Codex sub-thread); it is `needs_input` while one waits for the person. The hold has a
time limit: when no running subagent sent a frame for 30 minutes (and none waits for the person), they
are marked `lost` and the thread settles.

**A finished Codex subagent.** When a top-level Codex subagent ends `done` or `failed` and the main
agent is idle, the daemon starts a main turn whose input is a `<task-notification>` block with the
result (the shape Claude Code uses when it wakes its main agent for a background agent). The echo of
that input carries `meta: {source: "dispatch", internal: true, subagents: [ids]}`; every reader shows
it as a notice, never as the person's message. A result that ends during a main turn is handed over
when that turn ends (before the turn settles, so no idle goes out between), unless the main agent read it
itself (a `wait`). Never after a turn that ended on an error, a usage limit or a question, never while
the thread waits for the person, and never after the person stopped the reply (Stop, stop-all): the
results then wait for the next message. At most 3 such turns follow one message of the person; then one
notice (`dispatch_notice`, "Agents finished; ask to see their results.") and the results wait. A stopped
subagent is not handed over. The text is escaped, cut at 16,000 characters, and marked as subagent output.

A sub-thread belongs to the thread that spawned it: it is bound only from its own `thread/started` or a
spawn item (`subAgentActivity` `started`, `collabAgentToolCall` `spawnAgent`), never re-bound, and the
sub-threads of a stopped thread are interrupted, let go and never bound again.

| Route | Answer |
| --- | --- |
| `GET /api/terminals/:id/agents` | `{agents, live, running, support}`: every subagent of the thread, oldest first (from the journal, then the live session). One the journal shows running that the live session does not know (its session ended) reads `stopped`. `support` = `{subagents, stop, message}` is what the thread's harness can do (its adapter, `SubagentSupport`; a harness with none: all false). Each agent carries `can: {stop, message}`, what a view may offer for it now. A view reads these flags, never `harness`. |
| `GET /api/terminals/:id/agents/:agentId/journal` | One subagent's items, paged like `GET …/journal` (`before=`, `after=`, `limit=`): `{agent, items, firstSeq, lastSeq, hasMore}`. With no journal frame of it and no cursor, `history` holds its steps from the harness (Claude: its sidechain transcript `<session>/subagents/agent-<id>.jsonl`, read as the agent user, no link, at most 8 MB; Codex: `thread/read` of the sub-thread). |
| `POST /api/terminals/:id/agents/:agentId/stop` | `{result:"stopped"}`; `404` unknown, `409` not running (or no live session), `501` it cannot be stopped on its own. Claude: the CLI's `stop_task` control request; Codex: `turn/interrupt` on the sub-thread. |
| `POST /api/terminals/:id/agents/stop-all` | `{stopped, unsupported, mainInterrupted}`: every running subagent, and the main turn when it runs. |
| `POST /api/terminals/:id/agents/:agentId/message` | `{text}` → `{delivered:"via-parent"}`. No harness takes a person's text into a subagent directly, so the message goes to the thread's main agent under one line that names the subagent and the harness's own tool (Claude Code `SendMessage` to the agent id, Codex `followup_task` to its task path). `409` when `can.message` is false (no harness id for it yet, or a harness with no adapter). Owner only. |

The reads have the key rules of the journal route; the stops are owner only. Under the business
profile all four are allowed (a stop only takes power away).

## 13. Thread origin: who started a thread from outside the box

One top-level `origin` field in the create body (not in `config`: `config.origin` is the Chat
marker), kept on the thread row (`terminals.origin`). Two kinds:

| `kind` | Keys | Means |
|---|---|---|
| `"host"` | `hostName`, `assistantName` | A host shows this box's chats inside its own product, as its own assistant (capability `host-identity-v1`). |
| `"automation"` | `id`, `runId`, and optionally BOTH `hostName` and `assistantName` | A host's automation run. With the names, the run also presents as the host's assistant (capability `host-identity-v1`). |

```json
POST /api/sessions/:projectId/terminals
{"type":"claude-code","config":{"transport":"structured","approvals":"smart"},
 "origin":{"kind":"host","hostName":"Acme Hub","assistantName":"Ask"}}

{"type":"claude-code","label":"Weekly digest","config":{"transport":"structured","approvals":"smart"},
 "origin":{"kind":"automation","id":"weekly-digest","runId":"run_2026-12-03_01",
           "hostName":"Acme Hub","assistantName":"Ask"}}
```

- `origin` is checked strictly: exactly the keys of one row above, no other key; `id` and `runId`
  match `^[A-Za-z0-9_-]{1,128}$`; each name is 1 to 64 letters, digits, spaces or `. & ' ( ) _ -`,
  starting with a letter or digit; an automation run has both names or neither. Anything else, `null`
  included, is `400`, and no thread is made. An `origin` on a tab (notes, file), a queued thread or a
  handoff is `400`. Absent: a normal thread. A thread key may not send it.
- `GET /api/terminals/:id` and `GET /api/sessions/:projectId/terminals` return `origin` (`null` on a
  normal thread); `GET /api/chats` returns `origin` only on a thread that has one. It never changes.

### A host identity (kind `host`, or `automation` with the names)

- On every spawn and resume, on every harness, the system prompt starts with two sentences of fact:
  `You are <assistantName>, the assistant in <hostName>. The person sees this thread, their workspace
  and their Inbox in <hostName>, not the software or machine that runs you.` No rules.
- The rest of the text the daemon injects (thread context, plugin instructions, CLI tools, recap)
  names no product of this box. MCP server and tool names do not change, so allow-lists keep working.
- A thread made in this box's own client has no origin and runs exactly as before.
- A host sends a host identity only to a box that reports `host-identity-v1`.

### An automation run (kind `automation`)

- The web client shows a small "Automation" label on the thread row and on its tab.
- Nobody watches the run, so a question card (AskUserQuestion) never waits: the daemon answers it at
  once with the fixed text `This is a scheduled run; nobody is watching, so questions can't be answered live.`
  on the reply path (the model reads it as the question's tool result). The journal then has a
  `notice` item whose payload is
  `{"type":"system","subtype":"automation_answer","source":"automation","requestId":"…","message":"<the text>"}`,
  and (Claude Code) the `user` item with the `tool_result` that carries the same text. A harness that
  drops a reply's text (Codex) gets a plain deny, and the text follows as a message.
- Nobody can approve anything in the run either, so a request that would wait for a person (a gated
  tool the thread's approvals send to a person, or an MCP server's approval form) never waits: the
  daemon refuses it at once with the fixed text `This is a scheduled run; nobody is watching, so this
  action can't be approved live and was refused. Do what you can without it, and say in your answer
  what you could not do.` on the deny path, and the run goes on. The journal then has a `notice` item
  whose payload is
  `{"type":"system","subtype":"automation_refused","source":"automation","requestId":"…","toolName":"…","message":"<the text>"}`.
  A host reads these items to tell the person what the run skipped (and to mark the run as needing
  them). Approvals that the host gives itself do not pass through the box: its own tools decide them.
  The thread's approval setting is unchanged; only a request that would wait is answered.
- Idle info (section 10): while such a thread is `working`, the heartbeat's `lastActivityAt` is the time
  of the beat, and `threads.automationRuns` counts them. They are not in `automations.enabled`, which
  counts only the work the box starts by itself.
- Business profile: create with `origin` passes the `thread.create` check like any chat thread (and gets
  `approvals: "smart"`); `GET /api/terminals/:id`, `…/status`, `…/journal`, `GET …/terminals` and
  `POST …/interrupt` are allowed. Box automations (schedules create, change, run-now; `role.enable`;
  `watch.create`) stay refused.

## 14. Notifications for a native app

Capabilities `apns-v1`, `notify-v1` and `chat-client-id` (section 1). A native app (the Dispatch iPhone
app) checks for each one before it uses its part. The app signs in like a phone browser (the access
token or a pairing code on `POST /api/access/login`) and sends the device cookie it gets on every call.
No route, event, log line or error holds the APNs key or a device token.

### Check the address before the cookie (capability `access-prove-v1`)

Over plain http (a LAN address) anyone on the path can see a cookie. So before the app sends its
cookie to an address, it asks that address to prove that it knows the cookie, without the cookie.

`POST /api/access/prove` `{"deviceId":"<the device id of the cookie>","nonce":"<64 lowercase hex characters>"}`

- No credential: the route passes the access gate as `POST /api/access/login` does, under each profile,
  with or without `Origin` (a web page's `Origin` must still be allowed, as on the sign-in route). It
  reads no cookie and sets none. A key (a thread's, Chat's, a plugin's) is not looked at: it gets the
  answer of a caller with nothing.
- `nonce`: `^[0-9a-f]{64}$` (the app makes 32 new random bytes for each check). `deviceId`:
  `^[A-Za-z0-9_-]{8,64}$`, the id part of the cookie `v2.<deviceId>.<mac>`. Else `400 {"error":"bad_request"}`.
- `200 {"proof":"<64 lowercase hex characters>"}`, where
  `proof = hex(HMAC-SHA256(key, UTF-8("dispatch-prove-v1|" + nonce + "|" + deviceId)))` and
  `key = SHA-256(UTF-8(cookie value))`, the 32 raw bytes. The cookie value is the whole value of the
  `dispatch_access` cookie (`v2.<deviceId>.<mac>`). The app computes the same from its own cookie and
  compares in constant time; it sends the cookie only on a match.
- A device id that is not in the device list (never made, revoked, or of a token before
  `dispatch access rotate`) gets the same `200` shape, made with a random key of this daemon run. It
  is stable for one run and does not verify, so the answer says nothing about which ids exist.
- Limit: 30 requests a minute for each caller (the limiter of the sign-in route, with its own counters).
  Each request counts. Then `429 {"error":"too_many_tries"}`. And at most 6000 proofs a minute for the
  whole daemon, whatever the caller and its `X-Forwarded-For` header (a caller on the Mac names its
  client in that header), with the same `429`.

Worked example (the daemon's test and the app's test use it):

| | |
| --- | --- |
| access token | `vector-token-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA` |
| `deviceId` | `iphone-vector-01` |
| cookie value | `v2.iphone-vector-01.YgzFTxpAreVjrIqZ-yHLbHEwZwlCXqyTHErrG34eVM0` |
| `nonce` | `0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef` |
| `proof` | `8e02da6afa759815eda7d1137d1aa900b989052d1dec3a6a3c582232292302df` |

### The APNs key (owner)

The owner pastes the key from the Apple developer account (Keys, Apple Push Notifications service) in
Settings > Notifications > iPhone app. The daemon keeps it in `<dataDir>/apns.json` (mode 0600). No
route answers it, and the file routes do not serve it.

| Route | Body | Answer |
| --- | --- | --- |
| `GET /api/push/apns` (owner-strict) | | `{"configured":false}`, or `{"configured":true,"keyId":"…","teamId":"…","bundleId":"…"}`. Never the key. |
| `PUT /api/push/apns` (owner-strict) | `{"keyId":"ABC1234DEF","teamId":"TEAM123456","bundleId":"com.example.dispatch","key":"-----BEGIN PRIVATE KEY-----…"}` (`key`: the text of the `.p8` file) | `200 {"configured":true,"keyId","teamId","bundleId"}`. A refused key: `400 {"error":"bad_apns_key","message":"…"}`, with one of the messages `keyId must be 10 capital letters or digits.`, `teamId must be 10 capital letters or digits.`, `bundleId is not a valid bundle identifier.`, `key is not an APNs .p8 key (an EC P-256 private key in PEM text).` The message never repeats the input. |
| `DELETE /api/push/apns` (owner-strict) | | `204`. |
| `POST /api/push/apns/test` (owner-strict) | | One test notification ("Dispatch", "Test notification") to every registered iPhone, presence ignored, not to Web Push: `200 {"sent":1,"failed":[{"deviceId":"…","reason":"BadDeviceToken"}]}`. `reason` is Apple's reason, or `error` when the send did not reach Apple. No key saved: `409 {"error":"apns_not_configured"}`. |

Owner-strict: a local call with no credential must look like the web page. The business profile
refuses the six APNs routes (a hosted box has no signed-in devices). This check is not a lock: a
process on the Mac with no credential that sends an `Origin` header (or `Sec-Fetch-Site: same-origin`)
passes it, as the web page does (rule SEC-05). So any program that runs as the owner on the Mac can
read and replace the APNs key and report presence; a key (a thread's, Chat's, a plugin's) cannot.

### A device token

| Route | Body | Answer |
| --- | --- | --- |
| `POST /api/push/apns/devices` | `{"token":"<hex>","environment":"sandbox"}` or `"production"` | `200 {"ok":true,"deviceId":"…"}`. |
| `DELETE /api/push/apns/devices` | | `204`: the caller's own token goes. |

- Both need the cookie of a signed-in device. A bearer token, and a tailnet or local admission
  with no cookie answer `403 {"error":"device_required"}`.
- The device id is the cookie's, never a value of the body. One signed-in device holds one token: a
  new token replaces the old one.
- `token`: hex, 64 to 200 characters, an even length. The daemon stores it in lower case. Any other
  form answers `400 {"error":"bad_token"}`, and the token is not in the answer. `environment`: any other
  value answers `400 {"error":"bad_environment"}`.
- A revoke of the device (Settings > Devices), and `dispatch access rotate`, remove its token: the
  daemon checks each APNs device against the signed-in devices before a send.
- Apple's `410` and `BadDeviceToken` remove the token. Each other failure keeps it.
- Settings > Notifications lists an APNs device with the host `api.push.apple.com` (or
  `api.sandbox.push.apple.com`) and the name `iPhone app` (the user agent `Dispatch-iOS/<version> (iPhone)`);
  its remove (`DELETE /api/push/subscriptions/:deviceId`) works for it.
- `GET /api/whoami` answers `{"kind":"owner","deviceId":"…"}` for a device cookie. No `deviceId`: the
  app must sign in again before it registers.

### The APNs notification

```json
{"aps":{"alert":{"title":"Chat","body":"The build passed. 3 tests…"},"sound":"default","thread-id":"5120eae6:chat","badge":2,"category":"CHAT_REPLY"},
 "dispatch":{"kind":"chat","i":812,"url":"/chat","from":"5120eae66ed604708a6cb73150e4ddc3"}}
```

- `kind`: `chat`, `notify`, `thread`, `inbox`, `account`, `plugin`, `share` or `role`. `category` is
  `CHAT_REPLY` for `chat` only.
- `thread-id` (the group on the lock screen): `chat`, `thread:<terminalId>`, `inbox`, `account`,
  `plugin:<id>`.
- `dispatch` holds only the fields that the kind has: `i` (the Chat row of a reply or a notice, when
  Chat logged one), `terminalId` and `sessionId` (a thread bell, a notice, a role message, a share
  request), `dropId` (an Inbox item), `url` (an app path).
- `from` (capability `apns-from-v1`): the tag of the receiving device's pairing: the first 16 bytes, in
  lower-case hex, of HMAC-SHA256(SHA-256(the device's cookie value), `"dispatch-push-v1|<deviceId>"`). The key
  is the key of `POST /api/access/prove`; the prefix differs. The daemon makes one payload for each device. An
  app that is paired with several daemons computes the tag of each pairing from its own cookie and so knows
  which daemon sent the notification; a daemon cannot make another pairing's tag. The `thread-id` and the
  `apns-collapse-id` start with the tag's first 8 characters and `:`, so two daemons' notifications never
  group together or replace each other. No access token (a hosted box): no `from`, and no prefix.
- `badge`: the Inbox unread total at the time of the send.
- Headers: `apns-push-type: alert`, `apns-topic: <bundleId>`, `apns-priority: 10`. A sender's tag (a
  Chat reply, a usage warning, a plugin notification) is the `apns-collapse-id`; a tag over 64 bytes is sent as its
  SHA-256 hex. A payload over 4096 bytes gets a shorter body.
- The senders: Chat replied (title `Chat`, the first 140 characters of the reply; a failed turn says
  `Chat stopped with an error`; a stopped turn sends nothing; `chatReportAlerts` below can silence replies to
  thread reports), a thread's notice (`notify`), a new Inbox
  item (the body: the item's title only, or `New item`; the title: `<project> · <thread label>` for an item
  of a thread, `Inbox` for an item of a plugin), and the senders that existed before: the thread bell, the
  usage warning, roles, plugins and share requests.
- An Inbox item that a thread key writes names the key's thread and project: the daemon sets its
  `terminalId` and `sessionId` from the key, whatever the body says (a body that names another thread
  also loses its `terminalLabel` and `sessionName`). A thread's Inbox notifications and its notices
  share one budget: 6 in a rolling hour. A plugin has 12 Inbox notifications in a rolling hour.
- A new Chat notification replaces the one before it and rings again (`tag` and `apns-collapse-id`:
  `chat`). In the web app's icon badge, Chat notifications count once until the app is opened. An iPhone
  web app ignores the tag, so there the service worker closes the older one; iOS can refuse that in the
  first 30 seconds of a notification.

### Presence

`POST /api/push/presence` `{"deviceId":"…","foreground":true,"activeTerminalId":null,"view":"chat"}`.
`view` is `"chat"` while Chat is on the screen; leave it out (or `null`) for any other view. Any other
value answers `400`. The app sends the `deviceId` of its register answer.

- Owner-strict. A caller with a device cookie reports for its own device: the daemon takes the id from
  the cookie, and a body `deviceId` that differs is ignored (a signed-in browser's body id still counts
  as the id of that browser's Web Push subscription, for the thread rule below). A caller with no
  device cookie (the web page on the Mac, a browser that `tailscale serve` admits, a bearer token)
  reports under the `deviceId` of its body.

- An entry is good for 90 seconds, so a client sends it again inside that time.
- While some device reported Chat in the foreground in the last 90 seconds, a Chat reply rings no
  device.
- A device that reports a thread in the foreground gets no bell and no notice of that thread.
- A browser reports itself in the foreground only while its page is visible and the owner used it in
  the last 3 minutes.

### A Chat send with a client id

`POST /api/endless/send` `{"text":"…","project":null,"images":[],"clientId":"8f1c-2a"}`.

- `clientId`: 1 to 64 characters, `[A-Za-z0-9_-]`; optional. Any other value answers
  `400 {"error":"clientId must be 1 to 64 characters: letters, digits, _ or -"}`.
- A new message answers `202 {"ok":true}`. The first `user` row logged for it carries `clientId` in its
  `endless:message` event and in `GET /api/endless/messages`.
- The same `clientId` again inside 10 minutes (a daemon restart included) starts no turn and answers
  `200 {"ok":true,"duplicate":true}`.
- `purpose`: optional, and only `"memory"` (a question from the Memory view's "Ask your memory"). The
  turn runs as any Chat turn; its usage has the surface `memory` in Analytics. Any other value answers
  `400 {"error":"purpose must be 'memory' when it is given"}`.

### The newer page of Chat (capability `chat-after-page`)

`GET /api/endless/messages?after=<i>[&limit=<n>][&project=<id>]`: the rows with an index above `i`,
oldest first. `limit`: 1 to 200, default 50. `project`: only the rows of that project.
Answer: `{"messages":[…],"hasMore":<a row at or below i exists>,"hasMoreAfter":<more rows after this page>}`.
A view that opened a window with `around=<i>` reads the newer pages with `after=` (the index of the
last row it has) until `hasMoreAfter` is `false`. Without `after`, `around` or `before` the answer is
the newest page.

### The `notify` thread tool

A thread tells the owner one short thing: the tool `notify`, input `{"text":"…"}`. Its route:
`POST /api/terminals/:terminalId/notify` `{"text":"…"}`.

- A thread key (a role run's too) may notify for its own thread only. A local process with no
  credential and no sign of the web page is refused.
- The text: 1 to 500 characters after the daemon makes it one clean line (line breaks, control
  characters and direction marks become one space). Else `400 {"error":"bad_text","message":"text must be 1 to 500 characters."}`.
- Limit: 6 for one thread in a rolling hour, its notices and its Inbox notifications together (one
  counter). The seventh notice answers
  `429 {"error":"rate_limited","message":"This thread sent 6 notices in the last hour. That is the limit. Try again later."}`,
  and a seventh Inbox item is saved but rings nothing. A refused notice counts nothing.
- The daemon-wide limit: 60 notifications in a rolling hour, notices and Inbox notifications of every
  thread and plugin together. Over it a notice answers
  `429 {"error":"rate_limited","message":"Dispatch sent 60 notifications in the last hour. That is the limit. Try again later."}`
  and does not use a place of the thread's own limit. The limits are kept in memory: a restart starts
  them again.
- An unknown thread answers `404 {"error":"not_found","message":"thread not found"}`.
- `200 {"ok":true}`: one notification, title `<project> · <thread label>` (the daemon sets it; a thread
  cannot), body the text, kind `notify`, group `thread:<terminalId>`; and one line in Chat's log, which
  starts no Chat turn. The tool's result text is `Sent.` or the refusal's message.
- No APNs device and no Web Push subscription: `200 {"ok":true,"noDevice":true,"message":"No device is set up for notifications. The notice is in Chat's log."}`.
  The notice is still in Chat's log and counts in the limit. The tool's result text is that message.

### The text switch

`GET`/`PUT /api/settings/usage-limits` has `notificationText` (a boolean, default `true`). `PUT
{"notificationText":false}` turns the text off: a Chat reply then says `Chat replied` and a notice
says `Sent you a notice`, and a new Inbox item says `New item`. Each other notification keeps its text. Any value that is not a boolean
answers `400 {"error":"notificationText must be a boolean"}`. With the text on, the text passes through
Apple's push servers and the browser's push servers.

The same route has two switches for browsers: `browserChatReplies` and `browserInboxItems` (booleans,
default `true`). Off: Web Push subscriptions (a browser, the installed web app) get no Chat reply, or no
new Inbox item. The iPhone app (APNs) still gets both, and thread bells and notices still reach every
browser. Any value that is not a boolean answers `400 {"error":"browserChatReplies must be a boolean"}`
(or `browserInboxItems`). The owner only: a key gets `403`.

`chatReportAlerts` (a boolean, default `true`; a missing or bad stored value reads as `true`) is the switch
"Alert me when Chat replies to a thread report". It applies to every device, Web Push and the iPhone app
alike. On: every Chat turn that ends with a reply rings. Off: a turn that only answered thread reports sends
nothing, unless Chat needs the owner. That is so when Chat called `ledger_add` in the turn (also when the
ledger refused the item), or when a thread whose report the turn answered still waits for an answer at its end
(status `needs_input`). While it is off, Chat hears in each such turn how to alert the owner. These ring
whatever the switch says: a turn that a message of the owner started, a turn that failed, and a turn with a
line that no thread sent (Chat's own wake-up after a usage limit, and the notice that auto-resume gave up on a
thread). It is written the same way (owner only, `400 {"error":"chatReportAlerts must be a boolean"}`).

## 15. Accounts of Grok and Antigravity (4.22.0)

Owner only (a key gets `403`). An account id `cli` is the CLI's own login on the computer.

| Route | Body | Answer |
| --- | --- | --- |
| `GET /api/accounts` | | Every account of `claude`, `codex`, `grok` and `agy`, with `defaults`, `addable` (the providers that take a new account) and `prettyOnCliLogin` (the thread types whose Pretty threads run on the CLI login only, whatever account they name). An added Grok account has `signedIn`. An added Antigravity account has `signedIn` once a check answered (the check runs after the answer, at most one time in 30 seconds for an account). `threadCount`: the threads pinned to the account. No token. |
| `POST /api/accounts/:provider` | `{"label":"…"}` | `201 {"id","label"}`: a new account folder, not signed in yet. Only a provider in `addable` (`codex`, `grok`, and `agy` except under privilege separation or the business profile); else `404 {"error":"unknown provider"}`. |
| `PATCH /api/accounts/:provider/:id` | `{"label":"…"}` | The new account list. `404` for an unknown account. |
| `PUT /api/accounts/:provider/default` | `{"id":"…"}` | The defaults. |
| `DELETE /api/accounts/:provider/:id` | | `{unpinned, kept?}`: the threads pinned to it use the default at their next start. For Antigravity, `kept: {dir, count}` names the folder that keeps what its threads wrote in the account's home. |

Grok sign-in: there is no route of its own. The client makes a shell thread with
`config: {"signIn":"grok","accountId":"<id>"}` (`POST /api/sessions/:id/terminals`); it runs `grok login`
with that account's environment, so the login lands in the account's folder. A Grok thread of the
account starts with `GROK_AUTH_PATH` set to that account's `auth.json` and `GROK_HOME` set to a
folder of the account (the CLI's own config, plugins, memory and sessions, without its login).

Antigravity sign-in of an added account (the Google link and a code; strictly the owner's, even the read):

| Route | Body | Answer |
| --- | --- | --- |
| `POST /api/accounts/agy/:id/login` | | The sign-in session: `{id, status, url, error, createdAt, accountId}`; `url` is the Google link once `status` is `awaiting_code`. |
| `POST /api/accounts/agy/:id/login/code` | `{"code":"…","id":"<session id>"}` (`id` optional) | The session. A session that does not wait for a code: `400 {"error":"This sign-in ended. Start it again."}`. |
| `GET /api/accounts/agy/:id/login` | | `{"session": …}`, or `{"session": null}`. |
| `DELETE /api/accounts/agy/:id/login` | | `204`. |

The four answer `cli` with `400` (the CLI login signs in under Settings → Setup), an unknown id `404`,
and `501` when this daemon cannot sign Antigravity accounts in.

Usage: `GET /api/usage-limits/summary` (and the `usage-limits` event) has one entry for each account of
each tool: `{provider, accountId, label, plan?, asOf, windows, groups?}`. `groups`
(`[{name, window, usedPercent, resetsAt}]`) is for an Antigravity account with more than one model
group. Grok has no usage figure. `POST /api/usage-limits/refresh` takes `{"harness":"<terminal type>"}`
to read only that tool's accounts (an unknown one: `400 {"error":"unknown harness"}`).
`GET /api/usage-limits?terminalId=<id>` answers `{provider, accountId, supported, snapshot, paused}`
for that thread's account.
