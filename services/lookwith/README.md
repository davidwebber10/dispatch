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
| `wrangler.example.jsonc` | The template the deploy command fills in (`wrangler.jsonc` is git-ignored). |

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
