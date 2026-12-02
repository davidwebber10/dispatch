# lookwith: the share relay

A Cloudflare Worker with one Durable Object per share (`ShareRoom`). It joins a Dispatch daemon (the
host) and the viewers of one shared thread. It stores only the share's config and a salted PIN hash.
It never stores the thread.

Each Dispatch owner deploys their own copy on their own domain:

```bash
./bin/dispatch share-server deploy --domain share.example.com
```

See [docs/sharing.md](../../docs/sharing.md) for the steps, the security model and the limits.

## Files

| File | What it does |
|------|--------------|
| `src/index.ts` | The Worker: routes, owner auth (`Authorization: Bearer <OWNER_SECRET>`), security headers, rate limits. |
| `src/room.ts` | `ShareRoom`: the host socket, the viewer sockets, PIN join, presence, drafts, prompts. |
| `src/protocol.ts` | The wire contract. A byte-identical copy is in `packages/core/src/share/protocol.ts`; a test there fails when the two differ. |
| `src/crypto.ts` | PIN hash and constant-time compares. |
| `src/hosted.ts` | Hosted mode: the config check, install tokens, relay-signed share ids, the proof of work, IPv6 /64 rate keys. |
| `src/hosted-routes.ts` | Hosted mode: the `/api` routes (installs, create, owner and viewer routes, the operator routes). |
| `src/budget.ts` | Hosted mode: `Budget`, the singleton Durable Object that meters the day budget, quotas and bans. |
| `src/meter.ts` | Hosted mode: a room's counters (no timer, no alarm) and the host socket's rate limits. |
| `wrangler.example.jsonc` | The template the deploy command fills in (`wrangler.jsonc` is git-ignored). |
| `wrangler.hosted.example.jsonc` | Hosted mode on a staging hostname (`wrangler.hosted.jsonc` is git-ignored). |
| `_headers` | The viewer page's headers when static files do not run the Worker (hosted mode). |
| `scripts/operator.mjs` | Hosted mode: end a room, ban an install, read the day budget. |

## Routes

| Route | Who | What |
|-------|-----|------|
| `GET /api/health` | anyone | `{ ok, version, protocol }` |
| `GET /api/owner` | owner | checks the owner secret |
| `POST/PATCH/DELETE /api/shares/:id` | owner | create, change (mode, tools, end time, title), end |
| `GET /api/shares/:id/host` (WebSocket) | owner | the daemon's outbound host socket |
| `POST /api/shares/:id/join` | viewer | `{ pin, name }`, sets the `lw_<id>` cookie |
| `GET /api/shares/:id/ws` (WebSocket) | viewer | the viewer socket (same-origin only) |

## Local run

```bash
npm ci
npx wrangler dev --port 8799 --var OWNER_SECRET:<a local test secret of 32+ characters>
```

Point Dispatch at `http://127.0.0.1:8799` in Settings → Sharing (plain http is allowed for this
computer only). Never commit a real owner secret: `wrangler.jsonc` and `.dev.vars` are git-ignored.

## Hosted mode (lookwith.me for everybody)

Design: [docs/superpowers/specs/2026-12-01-hosted-relay-design.md](../../docs/superpowers/specs/2026-12-01-hosted-relay-design.md).
`HOSTED=1` turns it on. Without it, the relay is the self-hosted relay above, unchanged. The relay refuses to
start (every route answers `500 misconfigured`) when `HOSTED` and `OWNER_SECRET` are both set, or when hosted
mode has no `RELAY_KEY` secret or no `BUDGET` binding.

### Routes in hosted mode

| Route | Who | What |
|-------|-----|------|
| `GET /api/health` | anyone | `{ ok, version, protocol, hosted: true, relay }`; `relay` is `normal`, `degraded`, `full` or `unknown` |
| `POST /api/installs` | anyone | `{ ts, nonce }` with a proof of work → `201 { installId, token }` |
| `DELETE /api/installs/me` | install | revokes the token (no new shares) |
| `POST /api/shares` | install | create; the relay picks and signs the id → `201 { ok, id }` |
| `PATCH/DELETE /api/shares/:id`, `GET /api/shares/:id/host` | the install that made it | another install gets 404 |
| `/api/shares/:id/info, join, me, ws` | viewer | as self-hosted; an id the relay did not sign is 404 with no Durable Object |
| `/api/operator/*` | operator | 404 unless `OPERATOR_SECRET` is set and matches |

The token is `lw1.<installId>.<HMAC>`. The Worker checks the HMAC before any storage read. The install id holds
its UTC day, so the relay knows its age with no storage. The proof of work is SHA-256 of
`lookwith-install:<ts>:<nonce>` with `POW_BITS` leading zero bits (default 20), at most 10 minutes old, used once.

Refusals the daemon treats as final (it stops retrying, and the `x-lw-error` header names them):
`503 relay_budget`, `429 install_quota`, `403 banned`.

### The budget meter

`Budget` keeps the relay's usage per UTC day: incoming WebSocket messages, requests to rooms, storage writes,
active (not hibernated) room seconds, and host bytes. The cost estimate uses the prices in the env vars
(`wrangler.hosted.example.jsonc`). The levels are fractions of `DAILY_BUDGET_USD` (default $0.50), scaled from the
spec's monthly $8 / $11 / $13 of $15:

| Level | At | With $0.50 | The relay does |
|-------|----|-----------|----------------|
| normal | < 8/15 | < $0.27 | normal |
| degraded | ≥ 8/15 | ≥ $0.27 | presence ≤ 5/s, drafts ≤ 2/s; health `degraded` |
| full | ≥ 11/15 | ≥ $0.37 | no new shares (`503 relay_budget`); live shares go on; health `full` |
| end | ≥ 13/15 | ≥ $0.43 | every room ends with reason `budget` |

The worst month is 31 × $0.43 ≈ $13.40 of relay usage, plus the $5 plan. Installs younger than 7 days also
count in a separate pool (`NEW_POOL_USD`, default $0.10) with the same levels, so a flood of new installs stops
only new installs. Per install per day: 100,000 messages, 4 hours of active room time, 70 MB of host frames
(at 100 % no new share and its rooms run degraded; at 150 % its rooms end), 3 live shares, 10 viewers a share.
A link ends within 24 hours (View only) or 8 hours (Interact).

A room counts in memory, writes the counts to its storage every `METER_PERSIST_EVERY` messages (and when a
socket closes), and reports them every `METER_FLUSH_EVERY` messages and when it ends. There is no timer and no
alarm, so a quiet room hibernates. The first message after a wake asks for the level, and a create at the top
level sweeps the live rooms, so the top level also reaches rooms that sleep. If `Budget` does not answer, creates
are refused. The meter counts only the relay: the Cloudflare account has other Workers, so check the account's
billable usage after one week and tune the levels.

### Staging

1. `cp wrangler.hosted.example.jsonc wrangler.hosted.jsonc` and set the staging hostname.
2. `npx wrangler secret put RELAY_KEY --config wrangler.hosted.jsonc` (32+ random characters).
3. `npx wrangler secret put OPERATOR_SECRET --config wrangler.hosted.jsonc` (32+ random characters).
4. Build the viewer page: `(cd ../../packages/web && npx vite build --config vite.share.config.ts)`. It copies
   `_headers` into `dist-share`.
5. `npx wrangler deploy --config wrangler.hosted.jsonc`.
6. Point a test daemon at it: `DISPATCH_SHARE_HOSTED_URL=https://<staging host>` in the daemon's environment.
7. Load test: set test prices (for example `PRICE_WS_MESSAGE_PER_MILLION=30000`, `METER_FLUSH_EVERY=5`), then
   drive host messages and check each level (`test/hosted.live.test.ts` does this locally).

Moving lookwith.me itself to hosted mode (after Part B, end-to-end encryption): add the `BUDGET` binding, the `v2`
migration and the vars of the example to its `wrangler.jsonc`, `npx wrangler secret delete OWNER_SECRET`, put
`RELAY_KEY` and `OPERATOR_SECRET`, deploy. Rooms made with the owner secret have no install and no signed id, so
they end at the cutover.

### The operator command

```bash
export LOOKWITH_URL=https://lookwith.me
read -s LOOKWITH_OPERATOR_SECRET && export LOOKWITH_OPERATOR_SECRET
node scripts/operator.mjs status                  # today's cost, level, live rooms
node scripts/operator.mjs end <shareId> --ban     # end the room and ban the install that made it
node scripts/operator.mjs ban <installId>          # its rooms end, its creates get 403 banned
node scripts/operator.mjs unban <installId>
```

The share id is the part of the viewer link after the domain. There is no UI, no terms and no abuse contact.

### Cloudflare spend policies (the backstop; the owner runs these, no agent does)

The account is the owner's current account, so spend limits and included amounts cover the owner's other
Workers too. The relay's meter must stop first; the policies only catch a bug in the meter.

1. Find the account's normal Workers spend: Dashboard → Billing → Billable Usage, the last 3 months, the highest
   month of Workers usage (requests and CPU). Call it `W` dollars.
2. Dashboard → Billing → Spend Management (the spec's CLI form is
   `cf billing spend-policies create`; check `--help` for the exact flags before you run it):
   - Durable Objects: action `usage_block` at **$12**, email alerts at 80 % and 100 %.
   - Workers: action `usage_block` at **W + $5** (at least $5), so it never blocks the other Workers in a normal
     month; email alerts at 80 % and 100 %.
3. Dashboard → Notifications → Add → Billing → "Usage Based Billing" (or the account budget alert): an alert
   for the whole account at **$18**.
4. Dashboard → the lookwith.me zone → Security → WAF → Rate limiting rules (Fable 2): expression
   `starts_with(http.request.uri.path, "/api/")`, 100 requests per 10 seconds per IP, action Block for 60 seconds.

Cloudflare says a block is not instant and does not guarantee a maximum invoice. That is why the meter stops
at $0.43 a day.
