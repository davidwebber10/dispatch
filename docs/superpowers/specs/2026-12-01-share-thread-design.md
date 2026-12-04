# Share a thread live ("look over my shoulder") — design

Date: 2026-12-01. Owner decisions: approach A (relay on Cloudflare, the Mac connects out), each user
deploys their own server (BYO, the Mossad pattern), David's server is `lookwith.me`.

## Intent

The owner shares one live thread with another person. The other person opens a link, types a PIN, and
watches the thread as it runs. In "interact" mode they can also send prompts. The owner controls which
tools a viewer's prompt may use, and a small model screens each viewer prompt before it reaches the thread.
On a desktop, everyone sees everyone's mouse pointer and text selection, but only while a share is on.

## Goals

- Share from the thread right-click menu and from Thread details. Pretty threads and CLI threads.
- Share modal: View only or Interact; tool allowlist (Interact only); duration (default 2 hours, choices
  30 min, 1 h, 2 h, 8 h, 24 h, 7 days, Forever — Forever shows a warning).
- The link is `https://<server>/<share id>`, protected by a 6-digit PIN.
- Viewer prompts: Haiku screens each one on the owner's Mac. A clean prompt goes in. A flagged prompt
  waits for the owner, who gets a push alert and an Approve / Decline card. The viewer sees each state:
  Checking → Waiting for the owner → Sent / Declined.
- Presence (desktop only, share mode only): live pointers and text highlights, both directions,
  anchored to the content (a message and a text range, or a terminal cell), never to raw screen pixels.
- Each user deploys their own server with one command: `./bin/dispatch share-server deploy --domain <d>`.

## Non-goals

- No accounts on the server, no multi-owner server. One server belongs to one Dispatch owner.
- No viewing while the Mac is offline: the viewer sees "Offline" and the page resumes when the Mac returns.
- No mobile presence (mobile viewers can watch and prompt, without pointers).
- No sharing of a whole project, only one thread.

## Anti-goals

- The daemon never opens to the internet. Only an outbound WebSocket from the Mac.
- A viewer prompt never runs a tool outside the share's allowlist.
- A viewer never sees other threads, files, settings or secrets.

## Architecture

```
viewer browser ──https/wss──▶ Worker (lookwith.me) ──▶ Durable Object ShareRoom (one per share)
                                                              ▲
owner daemon (Mac) ──outbound wss (Bearer OWNER_SECRET)───────┘
owner web UI ──▶ daemon (/api/terminals/:tid/share, /share/ws)
```

### Server (`services/lookwith`, Cloudflare Worker + Durable Object + static assets)

- Secret `OWNER_SECRET` (wrangler secret). Owner calls carry `Authorization: Bearer <OWNER_SECRET>`.
- Routes:
  - `GET /api/health` → `{ ok, version, protocol }` (no auth).
  - `POST /api/shares` (owner) body `{ id, title, kind, mode, tools, pinHash, pinSalt, expiresAt|null }`
    → creates the room. The Mac generates the id and the PIN; the server stores only a salted hash.
  - `PATCH /api/shares/:id` (owner) → change `mode`, `tools`, `expiresAt`, `title`.
  - `DELETE /api/shares/:id` (owner) → ends the share: closes every socket, deletes storage.
  - `GET /api/shares/:id/host` (owner, WebSocket upgrade) → the host socket.
  - `GET /api/shares/:id/info` (no auth) → `{ exists, title?, expired }`; title only, nothing else.
  - `POST /api/shares/:id/join` body `{ pin, name }` → sets an HttpOnly cookie `lw_<id>` with a viewer
    token (random 32 bytes, stored hashed). Wrong PIN: 401. Lockout: 5 wrong PINs in 10 minutes
    locks the share for 10 minutes (429); 25 wrong PINs in total end the share and tell the host.
  - `GET /api/shares/:id/ws` (viewer cookie, WebSocket upgrade) → the viewer socket.
  - Every other path serves the viewer single-page app (`/<id>` is the share page). `X-Robots-Tag:
    noindex`, `Referrer-Policy: no-referrer`, a strict CSP, `X-Frame-Options: DENY`.
- Share id: 12 characters of lowercase base32 (60 bits). PIN: 6 digits. PIN hash: SHA-256 over
  `salt + pin` with a 16-byte salt, compared in constant time; the id's entropy plus the lockout carry
  the strength, the PIN is the second factor.
- The room alarm fires at `expiresAt`: it closes every socket and deletes the room storage.
- Hibernation WebSockets (`ctx.acceptWebSocket`), tags `host` or `viewer`; viewer attachment holds
  `{ vid, name }`.
- The room keeps the last snapshot from the host (in memory; also in storage, capped at 2 MB, so a
  viewer that joins while the host reconnects still sees the thread) and the live deltas after it.

### Protocol (JSON text frames, `v: 1`; source of truth `services/lookwith/src/protocol.ts`, copied
to core and web, a test keeps the copies identical)

Host → room: `snapshot` (Pretty: `{ kind:'pretty', items, title, busy }`; CLI: `{ kind:'cli', data
(base64 scrollback, capped 512 KB), cols, rows, title }`), `items` (upsert by item id), `busy`, `pty`
(base64 bytes), `resize`, `prompt-state` (`pid`, `state`: `checking|waiting|sent|declined|blocked`,
`reason?`), `presence` (the owner's), `config` (mode/tools/expiresAt changed), `end`.

Room → host: `viewers` (`[{vid,name}]`), `prompt` (`pid, vid, name, text`), `presence` (a viewer's),
`ended` (reason: `pin-abuse|expired|revoked`).

Viewer → room: `prompt` (`text`, max 8 KB, Interact only, one per 3 s), `presence`.

Room → viewer: `hello` (`vid`, `name`, `mode`, `tools`, `expiresAt`, `hostOnline`), the host frames
(`snapshot`, `items`, `busy`, `pty`, `resize`, `config`), `presence` (owner and other viewers),
`viewers`, `host` (`online`), `prompt-state`, `ended`.

Presence frame: `{ t:'presence', who:{ id, name, color }, cursor: Anchor|null, sel: Range|null }`.
Pretty anchor: `{ item, fx, fy }` (item id, fractions of the item box). Pretty range: `{ item, start,
end }` (text offsets in the item's rendered text). CLI anchor: `{ col, row }` (buffer cell); CLI range:
`{ start:{col,row}, end:{col,row} }`. Senders throttle to 20 frames per second.

### Daemon (`packages/core/src/share/`)

- `config` — server URL and owner secret (secret in `~/.dispatch/share-server.json`, mode 0600, never
  sent to the web; the web sees only `configured: true` and the URL); defaults (mode, minutes, tools).
- Store — SQLite table `thread_shares` (id, terminal_id, mode, tools, pin, expires_at, created_at,
  ended_at). The PIN stays on the owner's Mac so the owner can see it again in Thread details.
- Host connection — one outbound socket per live share, reconnect with backoff, snapshot on each
  (re)connect, forwards the thread's live stream (Pretty items / CLI bytes).
- Viewer prompt pipeline — mode check → Haiku screen → (flagged) owner approval with push alert →
  delivered to the thread with source `viewer` and the viewer's name → tool restriction for that turn.
- Tool restriction during a viewer turn — Pretty: the permission path denies a tool outside the
  allowlist. CLI: a `PreToolUse` hook asks the daemon and blocks a tool outside the allowlist.
- Routes (owner only): `GET/POST/PATCH/DELETE /api/terminals/:tid/share`,
  `POST /api/shares/:id/prompts/:pid/{approve,decline}`, `GET/PUT /api/settings/share-server`,
  `POST /api/settings/share-server/test`, WebSocket `/api/terminals/:tid/share/ws` (owner presence out,
  viewer presence + viewer list + pending prompts in).
- Expiry: the daemon also ends its side at `expiresAt` (closes the host socket, marks the row ended).

### Deploy (`./bin/dispatch share-server deploy --domain <d>`)

1. `npm ci` in `services/lookwith`; build the viewer bundle (`packages/web`, entry `share.html`, output
   `packages/web/dist-share`).
2. Write `services/lookwith/wrangler.jsonc` (git-ignored) from `wrangler.example.jsonc` with the domain
   as a custom domain.
3. Make a new owner secret (32 random bytes) unless one exists; `wrangler secret put OWNER_SECRET`
   through stdin; `wrangler deploy`.
4. Save the URL and the secret into `~/.dispatch/share-server.json`; check `GET /api/health`.
`--print` shows the steps without running them. Docs: `docs/sharing.md` and `services/lookwith/README.md`.

### Web

- Owner: Share modal (menu row "Share…" in ThreadMenu, also in Thread details); an active share shows
  the link, the PIN (copy buttons), viewers, time left, Extend, Stop sharing. A "Sharing" chip in the
  thread header with the viewer count. An approval card for a flagged viewer prompt. Settings → Sharing:
  the server URL, the status, Test connection, defaults, and the deploy command.
- Viewer page (`packages/web/share.html`): PIN + name gate, then the thread (Pretty: read-only chat;
  CLI: read-only xterm), "Offline" state, composer with prompt states in Interact mode, presence layer.
- Presence layer (desktop, pointer: fine): one module used by both pages.

## Owner decisions added 2026-12-01

- Approval policy per share (default in Settings): `approval: 'ask' | 'filter' | 'allow'`. Ask = the
  owner approves every viewer prompt; Filter (default) = Haiku screens, flagged prompts wait; Allow =
  no screen, no approval, shown as dangerous with a second confirm and a red tag in the share bar. The
  tool gate applies in every mode.
- Live drafts: viewers in Interact mode and the owner (eye toggle, default off) show text while typing.
  `draft` frames are relayed, never stored.
- One share bar at the bottom (below the composer; below the terminal for CLI on desktop) shows who
  is here, live drafts, and the owner's eye toggle. Names are required to join.
- Pointers: a ChatGPT-style rounded arrow in the person's color that glides, with the name in a pill
  under it; many people at once.
- Share indicator (tab, sidebar row, phone list): an eye with the viewer count, breathing only while
  people are in, amber while a prompt waits for approval.
- Opening another thread has no effect: share UI and frames exist only on the shared thread.
- A viewer never resizes a CLI thread's terminal. (Separately, branch `fix/pty-active-size` makes the
  most recently active device own the terminal size in Dispatch itself.)
- The server's home page is a generic splash page that names the host it runs on.

## Contracts between the parts (binding for every builder)

### Which threads

- Claude Code threads, Pretty and CLI: View only and Interact.
- Other harnesses (Codex, Grok, OpenCode, Chat): View only (no tool gate exists for them). The modal
  greys out Interact with the hint "Interact needs a Claude thread".

### Pretty thread content on the wire

The host sends **journal items** (`PublicJournalItem { seq, kind, at, payload, truncated? }`, from
`core/journal/replay.ts`), each wrapped as `{ id: String(seq), ...item }` so the room can upsert by `id`.
The snapshot holds the latest items (at most 400, and under the 2 MB cap). New items go out as the
recorder commits them (`ring.onCommit`), so the viewer sees whole messages, not single tokens; `busy`
frames drive a "working" indicator. Images: inline an image of 300 KB or less as a `data:` URL; replace a
bigger one with a text notice. A thread with no journal: build items from the conversation transcript.
The viewer page turns these items into `ConvItem`s with the same pure conversion the web uses for the
`journal` frame.

### Tool groups (modal checkboxes → tool names in `tools`)

| Group | Tool names | Default |
|---|---|---|
| Read files | `Read`, `Grep`, `Glob`, `LS` | on |
| Web | `WebSearch`, `WebFetch` | on |
| Edit files | `Edit`, `MultiEdit`, `Write`, `NotebookEdit` | off |
| Run commands | `Bash`, `BashOutput`, `KillShell` | off |
| MCP tools | `mcp__*` (prefix match) | off |

Every other tool (Agent, Task, Skill, …) is blocked in a viewer turn.

### Tool gate (one mechanism for Pretty and CLI)

A blocking `PreToolUse` HTTP hook. CLI threads already post `PreToolUse` to
`/api/events/claude/:terminalId`; Pretty Claude threads get the same hook. The route keeps its 204 for
every case except one: the terminal is in a viewer turn and the tool is not in the share's `tools`. Then
it answers 200 with
`{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"<name> shared this thread with you. The owner allows only: <list>."}}`.
For Pretty threads, the `can_use_tool` path checks the same gate first (belt and braces).
A viewer turn starts when the daemon delivers the viewer's prompt and ends at the thread's next idle
(Pretty `idle` event; CLI `Stop` hook). The gate state lives in one in-memory map in the share module:
`viewerTurn(terminalId) → { tools: string[], name } | null`.

### Daemon REST API (all owner only: `ownerOnlyStrict`, plus a `BUSINESS_ROUTES` row each)

```
GET    /api/settings/share-server          → ShareServerSettings
PUT    /api/settings/share-server          body { url?, secret?, defaults? } → ShareServerSettings
POST   /api/settings/share-server/test     → { ok: boolean, version?: string, error?: string }
GET    /api/shares                         → { shares: ShareInfo[] }          (live shares only)
GET    /api/terminals/:tid/share           → { share: ShareInfo | null }
POST   /api/terminals/:tid/share           body { mode, tools, minutes: number | null } → { share }
PATCH  /api/terminals/:tid/share           body { mode?, tools?, minutes?: number | null } → { share }
                                           (minutes resets the end time from now; null = forever)
DELETE /api/terminals/:tid/share           → { ok: true }
POST   /api/shares/:id/prompts/:pid/approve → { ok: true }
POST   /api/shares/:id/prompts/:pid/decline → { ok: true }
WS     /api/terminals/:tid/share/ws        owner presence (see below)
```

```ts
type ShareServerSettings = {
  configured: boolean;            // url and secret both set
  url: string | null;             // e.g. "https://lookwith.me"
  defaults: { mode: 'view'|'interact'; minutes: number | null; tools: string[] };
};
type ShareInfo = {
  id: string; terminalId: string; url: string; pin: string;
  kind: 'pretty' | 'cli'; mode: 'view'|'interact'; tools: string[];
  expiresAt: number | null; createdAt: number;
  hostOnline: boolean;            // the daemon's socket to the room is open
  viewers: { vid: string; name: string }[];
  pending: { pid: string; vid: string; name: string; text: string; reason: string; at: number }[];
  interactAllowed: boolean;       // false for non-Claude harnesses
};
```

Change events: the daemon emits `share:changed` with `{ terminalId }` on the same browser event channel
that carries `endless:signed-out`. The web refetches `GET /api/terminals/:tid/share` (and `/api/shares`).

Owner presence socket `/api/terminals/:tid/share/ws`: the owner's browser sends
`{ t:'presence', cursor, sel }` (protocol `Anchor`/`Range`); the daemon forwards it to the room as the
host's presence with `who = { id:'owner', name:<owner name, default "Owner">, color:'#0090ff' }`. The
daemon sends the browser every viewer `presence` frame from the room and `{ t:'viewers', list }`.

### Viewer source on messages

`MessageSource` gains `'viewer'`; the synthetic echo carries `meta: { source:'viewer', viewerName }` and
the source store keeps the name. `UserBubble` shows "FROM <name>" for a viewer message, styled like the
coordinator relay label. The text delivered to the model starts with
`[Shared viewer <name>] ` so the model knows who wrote it.

## Builder's calls (not decided by the owner)

- Haiku screen: `claude -p --model haiku`, no tools, the owner's own Claude login; output JSON
  `{ verdict: 'ok'|'flag', reason }`. A screen failure or timeout (20 s) counts as flagged.
- A viewer turn is marked from delivery until the thread's next idle; a second viewer prompt waits for
  the first turn to end.
- The Haiku screen flags: requests for secrets, keys or credentials; reading files outside the thread's
  working directory; destructive or irreversible actions; attempts to change the owner's settings or
  instructions; prompt injection. Everything else is clean.
