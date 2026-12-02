# lookwith: the share relay

A Cloudflare Worker with one Durable Object per share (`ShareRoom`). It joins a Dispatch daemon (the
host) and the viewers of one shared thread. It stores the share's config, a salted PIN hash, a salted
hash of the owner's name, and the last sealed snapshot with the sealed frames after it (for a viewer who
joins late).

Protocol 2 is end-to-end encrypted: the daemon and the viewer page seal the thread content with
AES-256-GCM under a per-share key that only the link's `#k=` carries. The relay cannot read the thread.
It routes by the plain routing fields, and applies its size and rate limits to the ciphertext. A plain
content frame is dropped. See [End-to-end encryption](../../docs/sharing.md#end-to-end-encryption) for
what is encrypted and what the relay still sees.

The key is the secret; the PIN is not one against the relay. The relay keeps SHA-256(salt + PIN) and sees
the PIN in each join request, and a PIN has about 2^40 values. The PIN is an online gate: the relay limits
wrong PINs per IP and per share.

Storage: `meta` (with `v: 2`), the sealed `metaFrame`, the sealed `snapshot`, and its log in chunks
(`log:<seq>`, one chunk per flush with the frames since the last; a new snapshot deletes the old chunks).
The flush runs on the room's one alarm, at most every 2 s, and writes only what changed. A snapshot that the
room asked for (`resync`) comes with `late: true`: the room keeps it for the next viewer who joins and does
not send it to the viewers who are there, unless the room had no snapshot (then every viewer gets it). A
snapshot loads the stored log first, so a room that just woke deletes the old chunks too. A room record with no `v: 2` mark is from protocol 1: the room
deletes all of its storage when a request or its alarm wakes it, and answers as if it is not there.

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
| `GET /api/health` | anyone | `{ ok, version, protocol }` (`protocol` is 2) |
| `GET /api/owner` | owner | checks the owner secret |
| `POST/PATCH/DELETE /api/shares/:id` | owner | create (`v: 2`, else `426 upgrade_required`; answers `protocol`), change (mode, end time, images, tabs), end |
| `GET /api/shares/:id/host?v=2` (WebSocket) | owner | the daemon's outbound host socket (no `v=2`: `426 upgrade_required`) |
| `POST /api/shares/:id/join` | viewer | `{ pin, name }`, sets the `lw_<id>` cookie |
| `GET /api/shares/:id/ws` (WebSocket) | viewer | the viewer socket (same-origin only) |
| `POST /api/shares/:id/images` | viewer | a sealed image upload: same origin only, a `Content-Length` header (else 411), within the size limit (else 413). Also in hosted mode |
| `GET /api/shares/:id/images/:imageId` | owner | the daemon takes a waiting image once (hosted mode: the install that made the room) |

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
| `GET /api/health` | anyone | `{ ok, version, protocol, hosted: true, relay }`; `relay` is `normal`, `degraded`, `full` or `unknown` (kept 30 s in the Worker) |
| `POST /api/installs` | the daemon | `{ ts, nonce }` with a proof of work, `content-type: application/json`, no `Origin` → `201 { installId, token }` |
| `DELETE /api/installs/me` | install | revokes the token: no new shares, its live rooms end, its host sockets are refused |
| `POST /api/shares` | install | create; the relay picks and signs the id → `201 { ok, id }` |
| `PATCH/DELETE /api/shares/:id`, `GET /api/shares/:id/host` | the install that made it | another install gets 404 |
| `/api/shares/:id/info, join, me, ws` | viewer | as self-hosted; an id the relay did not sign is 404 with no Durable Object |
| `/api/operator/*` | operator | 404 unless `OPERATOR_SECRET` is set and matches (`status`, `end`, `ban`, `unban`, `ban-day`, `unban-day`) |

The token is `lw1.<installId>.<HMAC>`. The Worker checks the HMAC before any storage read. The install id holds
its UTC day, so the relay knows its age with no storage. The proof of work is SHA-256 of
`lookwith-install:<ts>:<nonce>` with `POW_BITS` leading zero bits (default 20), at most 10 minutes old and 60 s
ahead, used once (also across the day rollover). The bits rise by one per `REGISTRATIONS_PER_POW_BIT` (100)
registrations of the day; the relay answers `400 { error: "bad_pow", bits }` and the daemon tries again, up to 28
bits. Registrations: 500 a day, 3 a day per IPv6 /64 or IPv4, 10 per /48 or /24, 100 per ASN. The Budget stores
keyed hashes of these, never an address. Owner operations are also rate limited per install (`install:<id>`).

Refusals the daemon treats as final (it stops retrying, and the `x-lw-error` header names them):
`503 relay_budget`, `429 install_quota`, `403 banned`.

### The budget meter

`Budget` keeps the relay's usage per UTC day: incoming WebSocket messages, requests to rooms, storage writes,
active (not hibernated) room seconds, and host bytes. HTTP requests to a room count, persist and report like
messages. The cost estimate uses the prices in the env vars
(`wrangler.hosted.example.jsonc`). The levels are fractions of `DAILY_BUDGET_USD` (default $0.50), scaled from the
spec's monthly $8 / $11 / $13 of $15:

| Level | At | With $0.50 | The relay does |
|-------|----|-----------|----------------|
| normal | < 8/15 | < $0.27 | normal |
| degraded | ≥ 8/15 | ≥ $0.27 | presence ≤ 5/s, drafts ≤ 2/s; health `degraded` |
| full | ≥ 11/15 | ≥ $0.37 | no new shares (`503 relay_budget`); live shares go on; health `full` |
| end | ≥ 13/15 | ≥ $0.43 | every room ends with reason `budget` |

The worst month is 31 × $0.43 ≈ $13.40 of relay usage, plus the $5 plan. Installs younger than 7 days also
count in a separate pool (`NEW_POOL_USD`, default $0.10) with the same levels, and they add to the day sum only
what the pool has left, so a flood of new installs stops only new installs.

Per install per UTC day, in dollars of the same estimate: an older install may use 5 % of the day budget
(`INSTALL_SHARE_OF_DAY`, $0.025), a young one 10 % of the pool (`INSTALL_SHARE_OF_POOL`, $0.01). At 100 % no
new share (`429 install_quota`); at 150 % its rooms end. Also: 70 MB of host frames, 50 creates, 3 live shares,
10 viewers a share. A link ends within 24 hours (View only) or 8 hours (Interact), counted from its creation;
a PATCH or the host's config frame cannot move it later or remove it.

What normal use costs at the default prices. A room awake costs about $0.0076 an hour (time awake $0.0058,
the snapshot write every 2 s $0.0018, an upper bound now that a flush writes only the new frames; messages and
requests are small): a 24 h View only link with 3 viewers and
2 hours of agent work is about $0.015.

| Install | Its quota | 2 h awake | Full (no new link) after | Its rooms end after |
|---------|-----------|-----------|--------------------------|---------------------|
| older than 7 days | $0.025 | 61 % | 3.3 h awake | 4.9 h awake |
| younger than 7 days | $0.010 | 153 % | 1.3 h awake | 2.0 h awake |

A room sleeps after about 10 s with no frame and costs nothing then, so "awake" is the time the agent or the
viewers send frames, not the life of the link. An older install fits a normal day comfortably. A new install
fits about 1 hour of streaming a day for its first week; raise `INSTALL_SHARE_OF_POOL` or `NEW_POOL_USD` if
staging shows that is too tight.

A room counts in memory, writes the counts to its storage every `METER_PERSIST_EVERY` messages (and when a
socket closes), and reports them every `METER_FLUSH_EVERY` messages and when it ends (also after a hibernation).
One storage-and-report step runs at a time. Each wake is charged `METER_PERSIST_EVERY − 1` messages, the most a
hibernation can drop from memory. There is no meter timer, so a quiet room hibernates; the room's one alarm
writes the snapshot at most every 2 s and ends the room at its end time. A Budget call gives up after 2 s. The first message after a wake asks for the level, and a create at the top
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
   The daemon's free relay is OFF by default until the owner switches it on in a release (`HOSTED_DEFAULT_ON` in
   `packages/core/src/share/config.ts`); `DISPATCH_SHARE_HOSTED=1` turns lookwith.me on for one daemon.
7. Run the load test below.

### Staging load test (a plan; the owner runs it)

The local test (`test/hosted.live.test.ts`) proves the logic. Staging proves the numbers. Run each step on the
staging Worker, read `node scripts/operator.mjs status` after each, and compare with Billing → Billable Usage for
the staging Worker the next day.

1. Normal use, real prices: one daemon, one View only link, 3 viewer browsers, 2 hours of agent work. Expect a
   meter cost near $0.015 and the install at about 60 % of its quota.
2. A hibernating room: a link with no frames for 1 hour, then one viewer. Expect no cost for the quiet hour.
3. A host flood: send host frames as fast as the socket takes them for 5 minutes. Expect `1008` closes, the
   daemon at its longest backoff, and the install at `install_quota`.
4. A viewer flood: 10 sockets on one link, each sending presence frames at 200/s. Expect `1008` on each socket.
5. HTTP only: 10,000 `GET /api/shares/<id>/info` from 20 addresses. Expect the requests in `usage.reqs`.
6. Registrations: 600 from many addresses. Expect the bits to rise, `registration_full` at 500, and the per-/48,
   per-/24 and per-ASN caps.
7. The levels: set `PRICE_WS_MESSAGE_PER_MILLION=30000` and `METER_FLUSH_EVERY=5`, drive host messages, and
   check degraded, full (`503 relay_budget`) and end (every room ends with `budget`, also sleeping rooms by the
   sweep at the next create).
8. Compare: the meter's day cost against the real bill for the same day. If the bill is higher, raise the
   prices in the vars (the meter must run high, never low).

Moving lookwith.me itself to hosted mode (after Part B, end-to-end encryption): add the `BUDGET` binding, the `v2`
migration and the vars of the example to its `wrangler.jsonc`, `npx wrangler secret delete OWNER_SECRET`, put
`RELAY_KEY` and `OPERATOR_SECRET`, deploy. Rooms made with the owner secret have no install and no signed id, so
they end at the cutover: see the operator step below.

### The operator command

```bash
export LOOKWITH_URL=https://lookwith.me
read -s LOOKWITH_OPERATOR_SECRET && export LOOKWITH_OPERATOR_SECRET
node scripts/operator.mjs status                  # today's cost, level, live rooms
node scripts/operator.mjs end <shareId> --ban     # end the room and ban the install that made it
node scripts/operator.mjs ban <installId>          # its rooms end, its creates get 403 banned
node scripts/operator.mjs unban <installId>
node scripts/operator.mjs ban-day <YYYY-MM-DD>     # a wave: ban every install that registered that UTC day
node scripts/operator.mjs unban-day <YYYY-MM-DD>
```

`status` lists the 10 installs that cost the most today, with the day each one registered. The share id is the
part of the viewer link after the domain. There is no UI, no terms and no abuse contact.

**Operator step at the cutover (owner-secret rooms).** A room made with the owner secret before the cutover has
no install and no signed id. The hosted Worker never routes to it (its id fails the signature check), but the
room still holds its storage and may keep an alarm. Before the cutover: on the old Worker, list the live shares
of the owner's daemon (`GET /api/shares` on the daemon) and stop each one (`DELETE` from the daemon, or Stop in
the app), so each room ends with `revoked` and deletes its storage. After the cutover, tell the daemon users
to share again; their old links answer "not found".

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
5. **Owner step: a WAF rate limit for all paths** (Fable review). Static files cost nothing per request, but the
   Worker runs for `/assets/*` and every request still counts against the account. Add a second rule: expression
   `true` (all paths of the zone), 300 requests per 10 seconds per IP, action Block for 60 seconds. Put it after
   the `/api/` rule. Check in Security → Events that a normal viewer page load (about 10 requests) never comes
   near it.

Cloudflare says a block is not instant and does not guarantee a maximum invoice. That is why the meter stops
at $0.43 a day.
