# lookwith.me for everybody: a hosted share relay with a hard cost cap

Status: design, 2026-12-01. Needs a Fable security review before a build.

## Why

The owner (2026-12-01): "could dispatch just provide this service for free? at the lookwith.me domain?
safely? … instead of making them launch their own server." Then: "do the server for everybody. lets make
sure we put cost quotas on the infrastructure. like max $20/mo for now. we dont need terms pp or abuse or
whatever. this is open source."

Today each owner deploys their own relay (`dispatch share-server deploy`), and the relay trusts one
`OWNER_SECRET`. A hosted relay serves many installs, so three things change: who may create and control a
room, who can read the content, and who pays.

## Goals

- A fresh Dispatch install can share a thread with no setup: lookwith.me is the default share server.
- **The operator cannot read shared threads** (end-to-end encryption, required, one code path for the hosted
  and self-hosted relays).
- One install can never see, change or end another install's room.
- **Total Cloudflare cost ≤ $20 a month** ($5 Workers Paid subscription + ≤ $15 usage), enforced twice: by
  Cloudflare spend limits and by a budget meter inside the relay that degrades and then refuses before the
  Cloudflare limit blocks.
- Self-hosting stays: the share-server setting can point to the owner's own relay.

## Non-goals

- Terms of service, privacy policy, abuse contact, content moderation (owner: open source, not needed).
- Accounts, sign-in, payments.

## Anti-goals

- The relay (or its operator, or a Cloudflare log) sees transcript text, prompts, drafts, file contents or
  image bytes.
- One install, or one person, can spend the month's budget and stop sharing for everybody for long.
- A budget stop ends a live share with no word to the owner and viewers.

## Design

### 1. Installs (who may create a room)

- `POST /api/installs` (no auth) → `{ installId, token }`. The token is 32 random bytes; the relay stores
  only its SHA-256. Rate limit: 3 registrations per IP per day (Cloudflare rate limiter) plus a global cap
  of 500 a day in the budget object.
- The daemon registers once on first share and keeps the token like the owner secret today (Keychain on
  macOS, the 0600 file elsewhere: packages/core/src/share/config.ts).
- Owner routes take `Authorization: Bearer <token>`. The room stores the creating `installId` at create;
  PATCH, DELETE and the host socket require the same install. A self-hosted relay keeps `OWNER_SECRET`
  mode (one install) so nothing changes for it.
- `DELETE /api/installs/me` revokes a token (the daemon calls it on "Use my own server" or reset).

### 2. End-to-end encryption (required)

- Per share, the daemon makes a 256-bit AES-GCM key. The viewer link is
  `https://lookwith.me/<id>#k=<base64url key>`. A browser never sends the fragment to a server. The PIN
  still gates the join (server side); the key gates reading.
- Encrypted (the relay forwards an opaque `{ t: 'enc', iv, ct }` envelope inside the existing frame type):
  transcript items and snapshots, PTY bytes, resize, prompt text and prompt-state text, drafts, presence
  selections' text, viewer→owner prompts and edits, and future tab cards.
- Plain (the relay needs them): frame type, viewer id, name, color, counts, timestamps, share config,
  pointer anchors (item ids and offsets, no text), ciphertext lengths for limits.
- IV: 96-bit random per frame. Key never in any request, log, push or Inbox drop except the link the owner
  copies. "Copy link" and "Copy link and PIN" copy the fragment; the PIN hint stays.
- Known limit (written in docs/sharing.md): the operator serves the viewer page's code, so a changed page
  could read the key. The build publishes the viewer bundle's SHA-256 in the release note and `/api/health`.

### 3. Budget meter (the relay's own cap)

A singleton Durable Object `Budget` keeps counters per UTC month: incoming WebSocket messages, HTTP
requests to rooms, alarm runs, room wake count and an estimate of DO duration (wakes × measured average
wake time × 128 MB). Rooms add to local counters and flush to `Budget` at most once per 60 s and on close
(one RPC each, so the meter costs < 2 % of what it measures). Prices live in config (`env` vars), set from
the Cloudflare pricing page, so an estimate can be corrected without a code change.

Estimated usage cost E (dollars, after the included allocations) drives three levels:

| E | The relay does |
| --- | --- |
| < $8 | normal |
| ≥ $8 | presence ≤ 5 per second per person, drafts ≤ 2 per second; health reports `degraded` |
| ≥ $11 | no new shares (`503 relay_budget`); live shares go on |
| ≥ $13 | every room ends with reason `budget` (viewers see "The free relay is full this month") |

The daemon shows `relay_budget` and `budget` to the owner as: "The free relay is full this month. Use your
own: Settings → Sharing → Use my own server." The month rolls over at 00:00 UTC on the 1st.

### 4. Cloudflare spend limits (the backstop)

Set with `cf billing spend-policies create` (Billing → Spend Management): `usage_block` policies for
**Durable Objects at $12** and **Workers at $2**, with email alerts at 80 % and 100 % to the account
owner. A budget alert for the account at $18. Cloudflare says blocking is not instant and does not
guarantee a maximum invoice, which is why the meter stops first (at $11–13).

### 5. Quotas per install (so one install cannot spend everybody's month)

- Live shares: 3. Viewers per share: 10. Link lifetime: Interact ≤ 8 h (as today); View only ≤ 24 h on the
  hosted relay (no "until I end it").
- Incoming messages per install per month: 2 million (≈ $0.02 of requests); host bytes per install per
  month: 2 GB. Over the quota → that install gets `429 install_quota` on create and its rooms degrade, then
  end at 150 %.
- The per-viewer and per-room rate limits that exist stay.

### 6. Daemon and app changes

- The default share server is `https://lookwith.me` (hosted mode); the setting offers "Use my own server"
  with today's deploy flow.
- Sharing → shows "Free relay: lookwith.me" and this month's state from `/api/health` (normal / degraded /
  full).
- The protocol version goes up. A hosted relay refuses a host socket without encryption. An old daemon gets
  a clear `upgrade_required`.

### 7. Rollout

1. Deploy the relay with the meter and installs, behind `HOSTED=1`, on a staging hostname; run the smoke
   test and a load test that drives the meter past each level (with test prices).
2. Set the Cloudflare spend policies.
3. Move lookwith.me to hosted mode. The owner's current install moves to an install token (its
   `OWNER_SECRET` stays valid only for its own existing rooms until they end).
4. Release Dispatch with the default switched.

## Cost estimate (to verify after one week of real use)

From the Durable Objects pricing page (2026-12-01): requests $0.15 per million after 1 million included,
incoming WebSocket messages billed 20:1, outgoing free; duration $12.50 per million GB-s after 400,000
GB-s included; hibernated idle time not billed. One person moving the pointer for an hour at 20 frames a
second ≈ 72,000 messages ≈ 3,600 billed requests and, at ~5 ms per wake, ≈ 46 GB-s: about $0.001. So $15
of usage is in the order of 10,000 person-hours of active sharing a month. The cap guards against abuse
and bugs (a reconnect loop), not normal use.

## Open for the builder

- The exact envelope format and where in `packages/web/src/share` decryption sits (one module, tested
  against the daemon's encrypt).
- How the meter measures average wake time (a sampled `Date.now()` delta in the handlers is enough).

## Review focus (for Fable)

1. Install tokens: registration abuse, a room bound to the wrong install, the self-host OWNER_SECRET mode.
2. E2E: anything that still leaks content in plain (names? pointer anchors? lengths? error messages?
   relay logs?), key handling in the daemon, the viewer page and copy/paste paths, IV reuse.
3. Budget: can one actor stop sharing for everybody cheaply (registration floods, many installs each under
   quota, join spam that wakes rooms)? Race and flush-loss in the meter.
4. Downgrade: can a hosted relay be made to accept a plain host frame, or a viewer page to accept plain
   content?
