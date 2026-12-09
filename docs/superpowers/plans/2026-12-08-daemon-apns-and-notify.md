# Daemon APNs and Notify Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the 4.22.0 daemon and web client able to serve a native iPhone app: notifications through APNs, a `notify` tool for threads, Chat presence, and a client id on a Chat send.

**Architecture:** One pure APNs sender (`push/apns.ts`) sits beside Web Push behind the one `PushService.fanOut`. Each sender builds one `PushNote`; two pure mappers make the Web Push payload and the APNs payload from it. The APNs key is in `<dataDir>/apns.json`. A device token row belongs to the signed-in device of the cookie, and each path that ends that device removes the row.

**Tech Stack:** Node 22 (`node:http2`, `node:crypto`), TypeScript ESM, Express, better-sqlite3, vitest, supertest. Web: React, zustand, Phosphor icons, vitest, testing-library.

**Spec:** `docs/superpowers/specs/2026-12-08-iphone-chat-app-design.md`: section 6, and the daemon and web lines of sections 5.2, 5.8, 7 and 8. The iPhone app (Swift, `apps/ios`) is a different plan. The section "Contract" below is fixed between the two plans.

## Global Constraints

- Core imports need explicit `.js` extensions (ESM). The build and the tests pass without them, but the daemon does not start. Task 12 smoke-starts the built daemon.
- Run core tests with `env -u DISPATCH_API -u DISPATCH_AUTH` in front. Without it, about 93 MCP tests fail for an unrelated reason inside a Dispatch thread.
- Test runs: run the affected test files while you work, then the full suite one time in Task 12. Do not pipe a test run through `head` or `tail`. Write the output to a file, then read the file. Never kill a process that you did not start.
- Never build in the main checkout `/Users/davidwebber/Sites/dispatch` (the live daemon serves from it). All work is in the worktree `/Users/davidwebber/Sites/dispatch-worktrees/release-4.22.0`.
- Never start a second daemon against the real `~/.dispatch`. An isolated daemon is `HOME=<fake> PORT=<free port> node dist/server.js` after a build in the worktree. Port 3999 is often busy; use another port.
- Git: commit after each task. Never use `git stash`, `git reset --hard`, `git checkout -- .` or `git clean`. Never push. Never tag. Never run `dispatch release`.
- UI: no emoji as icons. Controls use Phosphor icons. A fixed-width icon button needs `padding: 0`.
- No background job that scans on a timer. Write a record when the event happens, through the server events that exist.
- This plan does not change the four `package.json` versions.
- No test sends a request to Apple.
- No new npm package. The APNs sender uses only `node:http2` and `node:crypto`.
- No route, event, log line or error message contains the APNs key or a device token.
- Every new route needs a row in `packages/core/src/profile/business-routes.ts`; `tests/profile/business-routes.test.ts` fails until the row exists.

## Review Focus

1. **A body that grows when JSON escapes it** (5,000 quote marks, control characters or emoji), or a tag longer than 64 bytes. The owner expects the notification to arrive, clipped. Pinned in Task 4 (`apnsPayload`) and Task 1 (`collapseIdOf`).
2. **The APNs host is down or slow.** The owner expects the Web Push sends, the other iPhones and the end of the Chat turn to continue. Pinned in Task 1 (timeout, reconnect) and Task 4 (parallel sends, a send that throws).
3. **A device token in an unexpected form** (upper case, not hex, an odd length), or the same token from a second signed-in device. The owner expects one row for one phone, and no token in an error. Pinned in Task 3.
4. **A Retry with the same `clientId` while the first send still waits for its row, or after a daemon restart.** The owner expects one message and one turn. Pinned in Task 7.
5. **A `notify` text with line breaks, control characters, direction-override characters, only white space, or 501 characters.** The owner expects one clean line or a clear refusal. Pinned in Task 8.

---

## Contract (fixed; the iPhone app plan uses the same text)

- `PUT /api/push/apns` (owner-strict), body `{keyId: string, teamId: string, bundleId: string, key: string /* the .p8 PEM text */}` → `200 {configured: true, keyId, teamId, bundleId}`. Stored in `<dataDir>/apns.json`, mode 0600. `GET /api/push/apns` → `{configured: boolean, keyId?, teamId?, bundleId?}`, never the key. `DELETE /api/push/apns` → `204`. `POST /api/push/apns/test` (owner-strict) sends one test notification to every APNs device and answers `{sent: number, failed: [{deviceId, reason}]}`.
- `POST /api/push/apns/devices`, body `{token: string /* hex */, environment: 'sandbox' | 'production'}` → `200 {ok: true, deviceId}`. It needs the cookie of a signed-in device (a `Credential` of kind `cookie` with a `deviceId`). Any other admission answers `403 {error: 'device_required'}`. The device id is the cookie's. One token for one signed-in device. `DELETE /api/push/apns/devices` removes the caller's own token → `204`.
- A revoke of the signed-in device, "end every device" and `dispatch access rotate` remove the APNs token rows they cover. The Settings > Notifications list shows APNs devices with host `api.push.apple.com` (or the sandbox host), and its per-device remove works for them.
- `POST /api/push/presence` body gains `view?: 'chat'`. Presence is keyed by the `deviceId` that the caller sends today. An APNs device sends the id it got from `POST /api/push/apns/devices`.
- `POST /api/endless/send` body gains `clientId?: string` (1 to 64 characters, `[A-Za-z0-9_-]`). The first `user` row logged for that message carries `clientId` in its `endless:message` event and in `GET /api/endless/messages`. A second send with the same `clientId` inside 10 minutes starts no turn and answers `200 {ok: true, duplicate: true}`.
- APNs payload: `{"aps": {"alert": {"title", "body"}, "sound": "default", "thread-id": <group>, "badge": <Inbox unread total>, "category": <only for kind chat: "CHAT_REPLY">}, "dispatch": {"kind": "chat" | "notify" | "thread" | "inbox" | "account" | "plugin" | "share" | "role", "i"?: number, "terminalId"?: string, "sessionId"?: string, "dropId"?: string, "url"?: string}}`. `thread-id` groups: `chat`, `thread:<terminalId>`, `inbox`, `account`, `plugin:<id>`. A sender's `tag` becomes the `apns-collapse-id` header. Headers: `apns-push-type: alert`, `apns-topic: <bundleId>`, `apns-priority: 10`.
- Capabilities added to the list of `GET /api/host-context`: `apns-v1`, `notify-v1`, `chat-client-id`.
- The thread tool is `notify`, input `{text: string}` (1 to 500 characters after trim), result text "Sent." or an error text. Limit: 6 calls for one thread in a rolling hour.
- A new setting beside the other notification settings: `notificationText: boolean`, default `true`. When false, a Chat reply's body is "Chat replied" and a `notify` body is "Sent you a notice".

## Decisions that the code forced

Neither the design nor the contract made these. Each one names the code that forced it.

- **D1. "End every device" is not in the code.** The code has only `POST /api/access/devices/end-legacy` (`server-routes.ts:367-371`) and `dispatch access rotate` (`packages/cli/src/index.ts:465-468`). The plan hooks `DeviceStore.onRevoke` (`auth/devices.ts:133-139`), which fires for a revoke, a cap eviction and a stale-token prune.
- **D2. A rotate raises no event.** `rotateAccessToken` only writes a file (`auth/access-token.ts:45`), and stale rows go only in `insert` and `list()` (`auth/devices.ts:150, 215`). The plan adds `DeviceStore.has(id)`, which prunes first, and the fan-out calls it for each APNs device before a send. No timer.
- **D3. `GET /api/whoami` names no device** (`auth/request-principal.ts:193`), but design 5.2 needs it. The owner answer gains `deviceId` when the principal has one.
- **D4. The first send answers `202`** (`routes/endless.ts:48`). It stays `202`. Only the duplicate answers `200`.
- **D5. `endless_messages` is append-only** (`db/schema.ts:372-375`), so `clientId` is a new column `client_id`, written at insert.
- **D6. The turn end does not say "stopped"** (`endless/turn-runner.ts:417-423`), and `onTurnEnded` does not run for a stop or for a failure before the process starts (`:418`). The plan adds `TurnDeps.onTurnDone`. "The reply" is the last `unii` row of the turn.
- **D7. `notificationText` lives in the `usage_limit_settings` blob** and in `GET`/`PUT /api/settings/usage-limits`, because `pushOnWarn` is the only daemon-wide notification setting (`limits/gauge-settings.ts:7-16`).
- **D8. Capabilities are in `platform/capabilities.ts:60`**, not in `caps.ts`.
- **D9. The web presence rule is "visible and used in the last 3 minutes"** (design 6.3). Today's `document.hasFocus()` test (`packages/web/src/App.tsx:182`) goes. This also changes the thread bell rule for browsers.
- **D10. A voice send to the Inbox sends no notification.** It writes the doc directly (`voice/hub.ts:117`), and the owner is in the call.
- **D11. `notify` is allowed for role runs** (`roles/role-policy.ts:30-33` is an allowlist; the design says every thread). The route also has `requireOwnerProof`, so a local process with no credential cannot send text to the phone.
- **D12. Business profile rows:** the six APNs routes get the `devices` refusal (a hosted box has no device store, `daemon/wire-auth.ts:120`); the notify route gets `allow(THREAD)`.
- **D13. `DISPATCH_APNS_ORIGIN`** is a test seam for Task 12. The daemon accepts only `http://127.0.0.1:<port>` or `http://localhost:<port>`. Any other value is ignored with one warning.
- **D14. Limits Apple sets:** a collapse id over 64 bytes becomes its SHA-256 hex; a payload over 4096 bytes gets a shorter body.
- **D15. With `notificationText` off,** only the two bodies of the contract change. An Inbox title and a share request text still pass.
- **D16. `DELETE /api/push/apns` is owner-strict too.** The contract names the policy of `PUT` and of the test route only; the removal of the key gets the same rule as its write (`auth/route-policy.ts:179-183`).

## File map

| File | Responsibility |
|---|---|
| `packages/core/src/push/apns.ts` (new) | Provider token, one HTTP/2 send, collapse id. Pure: no database, no settings. |
| `packages/core/scripts/fake-apns.mjs` + `.d.mts` (new) | A fake APNs server for vitest and for Task 12. |
| `packages/core/src/push/apns-key.ts` (new) | Validate, store and read `apns.json`. |
| `packages/core/src/db/apns-devices.ts` (new) | The `apns_devices` table. |
| `packages/core/src/routes/push-apns.ts` (new) | The six `/api/push/apns` routes. |
| `packages/core/src/push/note.ts` (new) | `PushNote` and the two payload mappers. |
| `packages/core/src/push/service.ts` | The fan-out, presence, and one `notify*` method for each sender. |
| `packages/core/src/push/thread-notify.ts` (new) | The `notify` rules: clean text, limit, title. |
| `packages/core/src/routes/notify.ts` (new) | `POST /api/terminals/:terminalId/notify`. |
| `packages/web/src/lib/presence.ts` (new) | When a browser is "in the foreground", and the report loop. |
| `packages/web/src/components/settings/IphoneAppCard.tsx` (new) | The key form and the Test button. |

## Commands

Paste these lines at the start of each shell call. A step that says "Run `core <files>`" means: call the function, then read the output file.

```bash
W=/Users/davidwebber/Sites/dispatch-worktrees/release-4.22.0
OUT=${TMPDIR:-/tmp}/dispatch-apns-plan; mkdir -p "$OUT"
core()  { (cd $W/packages/core && env -u DISPATCH_API -u DISPATCH_AUTH npx vitest run "$@" > "$OUT/core.txt" 2>&1; echo "exit $?"); }
web()   { (cd $W/packages/web && npx vitest run "$@" > "$OUT/web.txt" 2>&1; echo "exit $?"); }
types() { (cd $W && pnpm -C packages/core run typecheck > "$OUT/types.txt" 2>&1; echo "exit $?"); }
```

Before each commit of a task that changed core, run `types`. Expected: `exit 0`.

Test fixtures that several tasks use (write them at the top of each test file that needs them):

```ts
const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });            // node:crypto
const PEM = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
const GOOD = { keyId: 'ABC1234DEF', teamId: 'TEAM123456', bundleId: 'com.example.dispatch', key: PEM };
const TOKEN = 'a1'.repeat(32), TOKEN2 = 'b2'.repeat(32);
// Task 2 only: RSA_PEM from generateKeyPairSync('rsa', { modulusLength: 2048 }), P384_PEM from namedCurve 'secp384r1', exported the same way.
```

---

### Task 1: The APNs sender and the fake APNs server

**Files:**
- Create: `packages/core/src/push/apns.ts`
- Create: `packages/core/scripts/fake-apns.mjs`, `packages/core/scripts/fake-apns.d.mts` (the pattern of `scripts/strip-test-output.mjs` and its `.d.mts`)
- Test: `packages/core/src/push/apns.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces:

```ts
// push/apns.ts
export type ApnsEnvironment = 'sandbox' | 'production';
export interface ApnsKey { keyId: string; teamId: string; bundleId: string; key: string }
export interface ApnsMessage { token: string; environment: ApnsEnvironment; payload: string; collapseId?: string }
export type ApnsResult = { ok: true } | { ok: false; status: number; reason: string };
export type ApnsSend = (key: ApnsKey, msg: ApnsMessage) => Promise<ApnsResult>;
export const APNS_HOSTS: Record<ApnsEnvironment, string>;   // production: 'api.push.apple.com', sandbox: 'api.sandbox.push.apple.com'
export const PROVIDER_TOKEN_MAX_AGE_MS = 50 * 60_000;
export function providerToken(key: ApnsKey, nowMs: number): string;
export function collapseIdOf(tag: string): string;
export function apnsOriginFromEnv(value: string | undefined): string | null;
export function createApnsSender(opts?: { origin?: (env: ApnsEnvironment) => string; now?: () => number; timeoutMs?: number }): { send: ApnsSend; close(): void };
// scripts/fake-apns.mjs
export interface FakeApnsRequest { path: string; headers: Record<string, string>; body: string }
export interface FakeApns { port: number; origin: string; requests: FakeApnsRequest[];
  respond(fn: ((r: FakeApnsRequest) => { status: number; reason?: string; delayMs?: number }) | null): void; close(): Promise<void> }
export function startFakeApns(opts?: { port?: number }): Promise<FakeApns>;
```

- [ ] **Step 1: Write the failing tests** in `src/push/apns.test.ts`

```ts
const MSG = { token: TOKEN, environment: 'sandbox' as const, payload: '{"aps":{}}' };
const auth = (f: FakeApns, n: number) => f.requests[n].headers.authorization;

it('providerToken is an ES256 JWT that the public key verifies', () => {
  const [h, c, s] = providerToken(GOOD, 1_700_000_000_999).split('.');
  expect(JSON.parse(Buffer.from(h, 'base64url').toString())).toEqual({ alg: 'ES256', kid: 'ABC1234DEF' });
  expect(JSON.parse(Buffer.from(c, 'base64url').toString())).toEqual({ iss: 'TEAM123456', iat: 1_700_000_000 });
  expect(Buffer.from(s, 'base64url')).toHaveLength(64);
  expect(verify('sha256', Buffer.from(`${h}.${c}`), { key: pair.publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url'))).toBe(true);
});
it('sends one POST with the contract headers and the payload', async () => {
  expect(await sender.send(GOOD, { ...MSG, collapseId: 'usage-claude-5h' })).toEqual({ ok: true });
  const r = fake.requests[0];
  expect(r.path).toBe(`/3/device/${TOKEN}`);
  expect(r.headers).toMatchObject({ ':method': 'POST', 'apns-topic': 'com.example.dispatch', 'apns-push-type': 'alert', 'apns-priority': '10', 'apns-collapse-id': 'usage-claude-5h' });
  expect(auth(fake, 0)).toMatch(/^bearer [\w-]+\.[\w-]+\.[\w-]+$/);
  expect(r.body).toBe('{"aps":{}}');
});
it('sends no apns-collapse-id header when the message has none', async () => { await sender.send(GOOD, MSG); expect('apns-collapse-id' in fake.requests[0].headers).toBe(false); });
it('reuses the provider token for 50 minutes, then makes a new one', async () => {
  now = 0; await sender.send(GOOD, MSG); now = 49 * 60_000; await sender.send(GOOD, MSG); now = 50 * 60_000 + 1; await sender.send(GOOD, MSG);
  expect(auth(fake, 1)).toBe(auth(fake, 0)); expect(auth(fake, 2)).not.toBe(auth(fake, 0));
});
it("answers Apple's status and reason", async () => {
  fake.respond(() => ({ status: 410, reason: 'Unregistered' }));
  expect(await sender.send(GOOD, MSG)).toEqual({ ok: false, status: 410, reason: 'Unregistered' });
});
it('retries one time with a new token after 403 ExpiredProviderToken', async () => {
  fake.respond(() => (fake.requests.length === 1 ? { status: 403, reason: 'ExpiredProviderToken' } : { status: 200 }));
  expect(await sender.send(GOOD, MSG)).toEqual({ ok: true }); expect(fake.requests).toHaveLength(2);
});
it('a slow host gives a timeout result and never throws', async () => {
  fake.respond(() => ({ status: 200, delayMs: 500 }));
  expect(await createApnsSender({ origin: () => fake.origin, timeoutMs: 50 }).send(GOOD, MSG)).toEqual({ ok: false, status: 0, reason: 'timeout' });
});
it('a closed host gives unreachable, and the next send connects again', async () => {
  await fake.close();
  const r = await sender.send(GOOD, MSG);
  expect(r).toEqual({ ok: false, status: 0, reason: 'unreachable' });
  expect(JSON.stringify(r)).not.toContain(TOKEN);
  fake = await startFakeApns({ port: fake.port }); expect(await sender.send(GOOD, MSG)).toEqual({ ok: true });
});
it('a key that cannot sign gives a result with a fixed reason, not the key', async () => {
  const r = await sender.send({ ...GOOD, key: 'SECRET-NOT-A-KEY' }, MSG);
  expect(r).toEqual({ ok: false, status: 0, reason: 'bad_key' });
});
it('collapseIdOf keeps a tag of 64 bytes or less and hashes a longer one', () => {
  expect(collapseIdOf('usage-claude-5h')).toBe('usage-claude-5h');
  expect(collapseIdOf('x'.repeat(64))).toBe('x'.repeat(64));
  expect(collapseIdOf('é'.repeat(33))).toMatch(/^[0-9a-f]{64}$/);   // 66 bytes
});
it('apnsOriginFromEnv takes a loopback http origin only', () => {
  expect(apnsOriginFromEnv('http://127.0.0.1:4871')).toBe('http://127.0.0.1:4871');
  expect(apnsOriginFromEnv('http://localhost:4871')).toBe('http://localhost:4871');
  for (const v of [undefined, '', 'https://evil.example', 'http://10.0.0.5:4871', 'http://127.0.0.1.evil.example:80']) expect(apnsOriginFromEnv(v)).toBeNull();
});
```

`beforeEach` starts `fake = await startFakeApns()` and `sender = createApnsSender({ origin: () => fake.origin, now: () => now })`. `afterEach` calls `sender.close()` and `fake.close()`.

- [ ] **Step 2: Run to verify the failure**

Run: `core src/push/apns.test.ts`. Expected: FAIL, the import of `./apns.js` does not resolve.

- [ ] **Step 3: Write `scripts/fake-apns.mjs` and its `.d.mts`**

`http2.createServer()` (plain text, `127.0.0.1`, port 0 unless given). Default answer: status 200, empty body. A non-200 answer has the body `{"reason": "<reason>"}`. When the file is the main module (`node fake-apns.mjs --port N`), it prints `fake-apns listening on <port>`, then one JSON line for each request: `{"path", "topic", "collapseId", "payload"}` with `payload` parsed.

- [ ] **Step 4: Write `push/apns.ts`**

- Sign with `crypto.sign('sha256', input, { key: pem, dsaEncoding: 'ieee-p1363' })`. The default DER form makes a JWT that Apple refuses.
- Keep one `http2.connect` session for each origin. Call `session.unref()`. Drop the session on `error`, `close` and `goaway`, so the next send connects again.
- The default origin is `https://${APNS_HOSTS[env]}`. The default `timeoutMs` is `10_000`.
- Cache the provider token by `keyId`, `teamId` and a SHA-256 of `key`.
- `send` never rejects. Reasons that this module makes: `timeout`, `unreachable`, `bad_key`, and `unknown` when Apple's body has no `reason`.

- [ ] **Step 5: Run to verify the pass**

Run: `core src/push/apns.test.ts`, then `types`. Expected: all tests pass; `exit 0`.

- [ ] **Step 6: Commit**

```bash
git add packages/core/src/push/apns.ts packages/core/src/push/apns.test.ts packages/core/scripts/fake-apns.mjs packages/core/scripts/fake-apns.d.mts
git commit -m "feat(push): APNs sender on node:http2 with an ES256 provider token, and a fake APNs server"
```

---

### Task 2: The APNs key store and its routes

**Files:**
- Create: `packages/core/src/push/apns-key.ts`, `packages/core/src/routes/push-apns.ts`
- Modify: `packages/core/src/daemon/build.ts:509` (make the store; add `apnsKeys` to `DaemonServices`, `:201`), `packages/core/src/server-routes.ts:89-170` (dependency `apnsKeys`) and `:308` (mount at `/api/push/apns`), `packages/core/src/profile/business-routes.ts:450-455`, `packages/core/src/files/secret-paths.ts:39-45` (add `'apns.json'`), `docs/network-access.md:274-276`
- Test: `packages/core/src/push/apns-key.test.ts`, `packages/core/src/routes/push-apns.test.ts`, `packages/core/src/files/secret-paths.test.ts:31`, `packages/core/tests/auth/route-policy-completeness.test.ts:205`

**Interfaces:**
- Consumes: `ApnsKey` (Task 1).
- Produces:

```ts
// push/apns-key.ts
export interface ApnsKeyInfo { configured: boolean; keyId?: string; teamId?: string; bundleId?: string }
export class ApnsKeyError extends Error {}                      // the message is one of the four fixed texts
export interface ApnsKeyStore { get(): ApnsKey | null; info(): ApnsKeyInfo; set(input: unknown): ApnsKeyInfo; clear(): void }
export function createApnsKeyStore(dataDir: string): ApnsKeyStore;
// routes/push-apns.ts  (Task 3 adds the device routes, Task 4 adds /test)
export function createApnsRouter(deps: { keys: ApnsKeyStore; push: PushService; deviceOf?: (req: Request) => string | null }): Router;
// daemon/build.ts
DaemonServices.apnsKeys: ApnsKeyStore
```

Rules that `set` applies, each with its fixed message:

| Field | Rule | Message |
|---|---|---|
| `keyId` | `^[A-Z0-9]{10}$` | `keyId must be 10 capital letters or digits.` |
| `teamId` | `^[A-Z0-9]{10}$` | `teamId must be 10 capital letters or digits.` |
| `bundleId` | `^[A-Za-z0-9.-]{1,155}$` | `bundleId is not a valid bundle identifier.` |
| `key` | a string of at most 8,192 characters that `crypto.createPrivateKey` reads as an `ec` key on `prime256v1` | `key is not an APNs .p8 key (an EC P-256 private key in PEM text).` |

Routes: `GET /` (default `ownerOnly`) → `keys.info()`. `PUT /` with `ownerOnlyStrict` → `200 keys.info()`, or `400 {error: 'bad_apns_key', message}`. `DELETE /` with `ownerOnlyStrict` → `204`. Business rows: all three are `devices` (D12).

- [ ] **Step 1: Write the failing tests**

```ts
// src/push/apns-key.test.ts
it('set writes apns.json with mode 0600, and a new store reads the key back', () => {
  expect(createApnsKeyStore(dir).set(GOOD)).toEqual({ configured: true, keyId: 'ABC1234DEF', teamId: 'TEAM123456', bundleId: 'com.example.dispatch' });
  expect(fs.statSync(path.join(dir, 'apns.json')).mode & 0o777).toBe(0o600);
  expect(createApnsKeyStore(dir).get()).toEqual(GOOD);
  expect(fs.readdirSync(dir).filter((f) => f.startsWith('apns.json'))).toEqual(['apns.json']);   // no temp file stays
});
it('info never holds the key', () => { const s = createApnsKeyStore(dir); s.set(GOOD); expect(JSON.stringify(s.info())).not.toContain('PRIVATE KEY'); });
it.each([
  ['an RSA key', { ...GOOD, key: RSA_PEM }], ['a P-384 key', { ...GOOD, key: P384_PEM }], ['text that is no key', { ...GOOD, key: 'SECRET-TEXT' }],
  ['a short keyId', { ...GOOD, keyId: 'abc' }], ['no bundleId', { ...GOOD, bundleId: undefined }], ['no body', null],
])('refuses %s with a fixed message and stores nothing', (_n, input) => {
  const s = createApnsKeyStore(dir);
  let err: unknown; try { s.set(input); } catch (e) { err = e; }
  expect(err).toBeInstanceOf(ApnsKeyError);
  expect((err as Error).message).not.toMatch(/SECRET-TEXT|PRIVATE KEY/);
  expect(s.info()).toEqual({ configured: false }); expect(fs.existsSync(path.join(dir, 'apns.json'))).toBe(false);
});
it('clear removes the file', () => { const s = createApnsKeyStore(dir); s.set(GOOD); s.clear(); expect(s.get()).toBeNull(); expect(fs.existsSync(path.join(dir, 'apns.json'))).toBe(false); });

// src/routes/push-apns.test.ts  (a bare express app, as in src/routes/push.test.ts)
it('PUT answers the contract body, and no answer holds the key', async () => {
  const put = await request(app).put('/api/push/apns').send(GOOD);
  expect(put.status).toBe(200);
  expect(put.body).toEqual({ configured: true, keyId: 'ABC1234DEF', teamId: 'TEAM123456', bundleId: 'com.example.dispatch' });
  const get = await request(app).get('/api/push/apns');
  expect(get.body).toEqual(put.body);
  for (const r of [put, get]) expect(r.text).not.toContain('PRIVATE KEY');
});
it('GET with no key answers { configured: false }', async () => { expect((await request(app).get('/api/push/apns')).body).toEqual({ configured: false }); });
it('PUT with a bad key answers 400 bad_apns_key and does not echo the input', async () => {
  const r = await request(app).put('/api/push/apns').send({ ...GOOD, key: 'SECRET-TEXT' });
  expect(r.status).toBe(400); expect(r.body.error).toBe('bad_apns_key'); expect(r.text).not.toContain('SECRET-TEXT');
});
it('DELETE answers 204, and GET then answers { configured: false }', async () => { /* PUT, DELETE → 204, GET → { configured: false } */ });
```

In `secret-paths.test.ts:31`, add `inData('apns.json')` to the list. In `tests/auth/route-policy-completeness.test.ts`, beside the test at line 205, add a test "the APNs key routes are owner only: a thread key gets 403 `owner_only` on GET, PUT and DELETE, and a call with no credential gets 401 `auth_required` on PUT and DELETE", in the style of that neighbour.

- [ ] **Step 2: Run to verify the failure**

Run: `core src/push/apns-key.test.ts src/routes/push-apns.test.ts src/files/secret-paths.test.ts tests/auth/route-policy-completeness.test.ts tests/profile/business-routes.test.ts`. Expected: FAIL (modules missing; `apns.json` is not a secret path).

- [ ] **Step 3: Write `push/apns-key.ts`**

Write the file as the access token is written: a temp file `apns.json.<random>` with mode `0o600`, then `fs.renameSync`. `get()` reads the file one time and then keeps the value in memory; `set` and `clear` update both.

- [ ] **Step 4: Write the three routes, mount the router, add the business rows, the secret path and the docs line**

- [ ] **Step 5: Run to verify the pass**

Run: the command of Step 2, then `types`. Expected: PASS; `exit 0`.

- [ ] **Step 6: Commit**

```bash
git add packages/core/src/push/apns-key.ts packages/core/src/push/apns-key.test.ts packages/core/src/routes/push-apns.ts packages/core/src/routes/push-apns.test.ts packages/core/src/daemon/build.ts packages/core/src/server-routes.ts packages/core/src/profile/business-routes.ts packages/core/src/files/secret-paths.ts packages/core/src/files/secret-paths.test.ts packages/core/tests/auth/route-policy-completeness.test.ts docs/network-access.md
git commit -m "feat(push): APNs key store (apns.json, 0600) and its owner-strict routes"
```

---

### Task 3: Device tokens, their routes, and the paths that remove them

**Files:**
- Create: `packages/core/src/db/apns-devices.ts`
- Modify: `packages/core/src/db/schema.ts` (a migration `'apns-devices'` after `'share-tab-cards'`, about line 790), `packages/core/src/push/service.ts:63-83`, `packages/core/src/routes/push-apns.ts`, `packages/core/src/auth/devices.ts` (the `DeviceStore` interface and `:143-148`), `packages/core/src/auth/request-principal.ts:193`, `packages/core/src/daemon/build.ts:509`, `packages/core/src/profile/business-routes.ts`
- Test: `packages/core/src/routes/push-apns.test.ts`, `packages/core/src/auth/devices.test.ts`, `packages/core/src/daemon/wiring.test.ts`

**Interfaces:**
- Consumes: `createApnsRouter` (Task 2), `APNS_HOSTS`, `ApnsEnvironment` (Task 1).
- Produces:

```ts
// db/apns-devices.ts   (column types and time values as push_subscriptions in db/push.ts)
export interface ApnsDevice { deviceId: string; token: string; environment: ApnsEnvironment; label: string | null; createdAt: string; lastSentAt: string | null }
export function upsert(db: Database.Database, d: { deviceId: string; token: string; environment: ApnsEnvironment; label: string | null }): void;
export function list(db: Database.Database): ApnsDevice[];
export function markSent(db: Database.Database, deviceId: string): void;
export function remove(db: Database.Database, deviceId: string): boolean;
// push/service.ts
registerApnsDevice(deviceId: string, token: string, environment: ApnsEnvironment, label?: string | null): void;
removeApnsDevice(deviceId: string): boolean;          // also deletes the presence entry
listSubscriptions(): PushSubscriptionView[];           // Web Push rows, then one row for each APNs device with host APNS_HOSTS[environment]
revoke(deviceId: string): boolean;                     // true when a Web Push row or an APNs row went
// auth/devices.ts
DeviceStore.has(id: string): boolean;                  // runs dropStale() first
// routes/push-apns.ts
export function normalizeApnsToken(raw: unknown): string | null;   // /^[0-9a-f]{64,200}$/i with an even length → lower case
// GET /api/whoami, owner with a device: { kind: 'owner', deviceId }
```

Table: `apns_devices (device_id TEXT PRIMARY KEY, token TEXT NOT NULL UNIQUE, environment TEXT NOT NULL, label TEXT, created_at, updated_at, last_sent_at)`. `upsert` runs in one transaction: delete each row with this `token` and another `device_id`, then insert or update the row of `device_id` (an update keeps `created_at`).

Routes: `POST /devices` → `400 {error: 'bad_token'}`, `400 {error: 'bad_environment'}`, `403 {error: 'device_required'}`, or `200 {ok: true, deviceId}`. `DELETE /devices` → `403` or `204`. Both use the default `ownerOnly`. The default `deviceOf` reads `principalOf(req)` inside `try`: it returns `deviceId` only for `kind === 'owner' && via === 'cookie'` with a `deviceId`; a throw gives `null`. The label is `deviceLabelFromUserAgent(req.headers['user-agent'])`. Business rows: `devices` for both.

Wire in `daemon/build.ts` after line 509: `auth.devices?.onRevoke((id) => { pushService.removeApnsDevice(id); });` (the pattern of `daemon/sockets.ts:98`).

- [ ] **Step 1: Write the failing tests**

```ts
// src/routes/push-apns.test.ts  (bare app; createApnsRouter({ keys, push, deviceOf: () => current }) and createPushRouter(push) on the same app)
const post = (token: unknown, environment = 'sandbox') => request(app).post('/api/push/apns/devices').send({ token, environment });

it('registers the token for the cookie device and answers that device id', async () => {
  current = 'dev-1';
  const r = await request(app).post('/api/push/apns/devices').send({ token: TOKEN.toUpperCase(), environment: 'sandbox', deviceId: 'dev-evil' });
  expect(r.status).toBe(200); expect(r.body).toEqual({ ok: true, deviceId: 'dev-1' });
  expect(apnsDb.list(db)).toMatchObject([{ deviceId: 'dev-1', token: TOKEN, environment: 'sandbox' }]);   // lower case; the body's deviceId has no effect
});
it('a caller with no device cookie gets 403 device_required on POST and on DELETE', async () => {
  current = null;
  expect((await request(app).post('/api/push/apns/devices').send({ token: TOKEN, environment: 'sandbox' })).body).toEqual({ error: 'device_required' });
  expect((await request(app).delete('/api/push/apns/devices')).status).toBe(403);
});
it('one device holds one token, and one token belongs to one device', async () => {
  current = 'dev-1'; await post(TOKEN); await post(TOKEN2);
  expect(apnsDb.list(db).map((d) => [d.deviceId, d.token])).toEqual([['dev-1', TOKEN2]]);
  current = 'dev-2'; await post(TOKEN2);
  expect(apnsDb.list(db).map((d) => [d.deviceId, d.token])).toEqual([['dev-2', TOKEN2]]);
});
it.each(['zz'.repeat(32), 'a1'.repeat(31), 'a1'.repeat(32) + 'a', '', 42, null])('refuses the token %j with 400 bad_token and does not echo it', async (token) => {
  current = 'dev-1';
  const r = await request(app).post('/api/push/apns/devices').send({ token, environment: 'sandbox' });
  expect(r.status).toBe(400); expect(r.body).toEqual({ error: 'bad_token' });
});
it('refuses an environment that is not sandbox or production', async () => { /* 'dev' → 400 { error: 'bad_environment' } */ });
it("DELETE removes only the caller's own row and answers 204", async () => { /* rows dev-1 and dev-2; current = 'dev-1'; DELETE → 204; list → [dev-2] */ });
it("the Notifications list shows an APNs device with Apple's host and never the token, and its remove works", async () => {
  current = 'dev-1'; await post(TOKEN, 'production');
  const l = await request(app).get('/api/push/subscriptions');
  expect(l.body.subscriptions).toMatchObject([{ deviceId: 'dev-1', host: 'api.push.apple.com' }]);
  expect(l.text).not.toContain(TOKEN);
  expect((await request(app).delete('/api/push/subscriptions/dev-1')).status).toBeLessThan(300);
  expect(apnsDb.list(db)).toEqual([]);
});

// src/auth/devices.test.ts
it('has() is false for a device of the token before a rotate, and the revoke listeners run for it', () => { /* create a device; rotate the token; has(id) === false; the onRevoke spy got id */ });

// src/daemon/wiring.test.ts  (kit({ auth: 'gate' }), lan(k), the sign-in of lines 36-40)
test('APNs device: only the device cookie registers; a revoke of the device removes the row', async () => {
  const who = await request(server).get('/api/whoami').set('Host', LAN_HOST).set('Cookie', cookie);
  expect(who.body).toEqual({ kind: 'owner', deviceId: expect.any(String) });
  const reg = await request(server).post('/api/push/apns/devices').set('Host', LAN_HOST).set('Cookie', cookie).send({ token: TOKEN, environment: 'production' });
  expect(reg.body).toEqual({ ok: true, deviceId: who.body.deviceId });
  const bearer = await request(server).post('/api/push/apns/devices').set('Host', LAN_HOST).set('Authorization', `Bearer ${token}`).send({ token: TOKEN2, environment: 'production' });
  expect(bearer.status).toBe(403); expect(bearer.body).toEqual({ error: 'device_required' });
  k.peer.address = '127.0.0.1';   // a local caller that the gate admits with no credential
  expect((await request(server).post('/api/push/apns/devices').set('Host', 'localhost:3456').send({ token: TOKEN2, environment: 'production' })).body).toEqual({ error: 'device_required' });
  await request(server).delete(`/api/access/devices/${who.body.deviceId}`).set('Host', 'localhost:3456').set('Authorization', `Bearer ${token}`);
  expect(apnsDb.list(k.db)).toEqual([]);
});
test('after a token rotate the APNs row goes at the next check, with no timer', async () => {
  /* sign in, register */ rotateAccessToken(k.dir);
  expect(k.daemon.services.devices!.has(deviceId)).toBe(false);
  expect(apnsDb.list(k.db)).toEqual([]);
});
```

- [ ] **Step 2: Run to verify the failure**

Run: `core src/routes/push-apns.test.ts src/auth/devices.test.ts src/daemon/wiring.test.ts`. Expected: FAIL (`db/apns-devices.js` missing; `whoami` has no `deviceId`).

- [ ] **Step 3: Add the migration and `db/apns-devices.ts`**
- [ ] **Step 4: Add the four `PushService` methods and `DeviceStore.has`**
- [ ] **Step 5: Add the two device routes, the `whoami` field, the `onRevoke` wire and the business rows**
- [ ] **Step 6: Run to verify the pass**

Run: the command of Step 2 plus `src/push/service.test.ts tests/profile/business-routes.test.ts tests/auth`, then `types`. Expected: PASS; `exit 0`.

- [ ] **Step 7: Commit**

```bash
git add packages/core/src/db/apns-devices.ts packages/core/src/db/schema.ts packages/core/src/push/service.ts packages/core/src/routes/push-apns.ts packages/core/src/routes/push-apns.test.ts packages/core/src/auth/devices.ts packages/core/src/auth/devices.test.ts packages/core/src/auth/request-principal.ts packages/core/src/daemon/build.ts packages/core/src/daemon/wiring.test.ts packages/core/src/profile/business-routes.ts
git commit -m "feat(push): APNs device tokens bound to the signed-in device; a revoke or a rotate removes them"
```

---

### Task 4: The fan-out to both kinds of device, and the payload of each sender

**Files:**
- Create: `packages/core/src/push/note.ts`
- Modify: `packages/core/src/push/service.ts:97-134`, `packages/core/src/roles/service.ts:462-467` and `:606-611` (pass `kind: 'role'`), `packages/core/src/share/service.ts:195` and `:1812` (pass `kind: 'share'`), `packages/core/src/routes/inbox.ts:141-143` and `:169-182`, `packages/core/src/routes/push-apns.ts`, `packages/core/src/daemon/build.ts:149-198` and `:509`, `packages/core/src/profile/business-routes.ts`
- Test: `packages/core/src/push/note.test.ts`, `packages/core/src/push/service.test.ts`, `packages/core/src/routes/push-apns.test.ts`

**Interfaces:**
- Consumes: `ApnsSend`, `ApnsKey`, `collapseIdOf`, `createApnsSender`, `apnsOriginFromEnv` (Task 1); `ApnsKeyStore` (Task 2); `apnsDb`, `DeviceStore.has` (Task 3).
- Produces:

```ts
// push/note.ts
export type PushKind = 'chat' | 'notify' | 'thread' | 'inbox' | 'account' | 'plugin' | 'share' | 'role';
export interface PushNote { kind: PushKind; title: string; body: string; group: string; tag?: string; i?: number; terminalId?: string; sessionId?: string; dropId?: string; url?: string }
export function webPayload(n: PushNote): string;
export function apnsPayload(n: PushNote, badge: number): string;     // at most 4096 bytes
// push/service.ts
export interface ApnsDeps { key: () => ApnsKey | null; send: ApnsSend; deviceKnown?: (deviceId: string) => boolean; badge?: () => number }
constructor(db: Database.Database, opts?: { vapidDir?: string; send?: Sender; apns?: ApnsDeps });
notifyThread(t: { terminalId: string; sessionId: string; title: string; body: string; kind?: 'thread' | 'role' | 'share' }): Promise<void>;
sendApnsTest(): Promise<{ sent: number; failed: { deviceId: string; reason: string }[] } | null>;   // null: no key
// routes/inbox.ts
export function inboxUnreadTotal(db: Database.Database): number;      // the `total` of GET /api/inbox/unread
// daemon/build.ts
BuildDaemonOptions.apnsSend?: ApnsSend;                                // test seam
```

The mapping (the web payload of a sender that exists today does not change):

| Sender | `kind` | `group` | Web payload | Collapse id |
|---|---|---|---|---|
| Thread bell (`push/notify.ts`) | `thread` | `thread:<terminalId>` | `{title, body, terminalId, sessionId}` | none |
| Roles | `role` | `thread:<terminalId>` | the same | none |
| Sharing | `share` | `thread:<terminalId>` | the same | none |
| Usage warning | `account` | `account` | `{title, body, tag}` | `collapseIdOf(tag)` |
| Plugin | `plugin` | `plugin:<id>` | `{title, body, tag: 'plugin:<id>', url?}` | `collapseIdOf('plugin:<id>')` |
| Test | `account` | `account` | not sent to Web Push | none |

A thread sender with an empty `terminalId` (`roles/service.ts:609`) uses group `account` and no `dispatch.terminalId`. `dispatch` never holds an empty string.

The fan-out rules for APNs devices, in this order: no key → send nothing; `skip(deviceId)` → next device; `deviceKnown` given and false → remove the row, next device; send; `ok` → `markSent`; status `410` or reason `BadDeviceToken` → remove the row; any other failure → `console.warn('[push] APNs send failed:', reason)` with the reason only. Web Push sends and APNs sends run in parallel (`Promise.all`); a send that throws counts as a failure with reason `error`.

`POST /api/push/apns/test` (`ownerOnlyStrict`, business row `devices`): title `Dispatch`, body `Test notification`. It ignores presence. No key → `409 {error: 'apns_not_configured'}`.

`daemon/build.ts`: make the sender with `createApnsSender` (origin from `apnsOriginFromEnv(env.DISPATCH_APNS_ORIGIN)` when it is not null; one `console.warn` when the variable is set and refused). Give `PushService` `apns: { key: () => apnsKeys.get(), send: opts.apnsSend ?? sender.send, deviceKnown: auth.devices ? (id) => auth.devices!.has(id) : undefined, badge: () => inboxUnreadTotal(db) }`. Call `sender.close()` in the daemon's `stop`.

- [ ] **Step 1: Write the failing tests**

```ts
// src/push/note.test.ts
it('webPayload keeps the exact JSON of each sender that exists today', () => {
  expect(JSON.parse(webPayload({ kind: 'thread', title: 'P · T', body: 'Completed its task', group: 'thread:t1', terminalId: 't1', sessionId: 's1' }))).toEqual({ title: 'P · T', body: 'Completed its task', terminalId: 't1', sessionId: 's1' });
  expect(JSON.parse(webPayload({ kind: 'role', title: 'Role disabled', body: 'b', group: 'account', terminalId: '', sessionId: 's1' }))).toEqual({ title: 'Role disabled', body: 'b', terminalId: '', sessionId: 's1' });
  expect(JSON.parse(webPayload({ kind: 'account', title: 'a', body: 'b', group: 'account', tag: 'usage-claude-5h' }))).toEqual({ title: 'a', body: 'b', tag: 'usage-claude-5h' });
  expect(JSON.parse(webPayload({ kind: 'plugin', title: 'a', body: 'b', group: 'plugin:coach', tag: 'plugin:coach', url: '/x' }))).toEqual({ title: 'a', body: 'b', tag: 'plugin:coach', url: '/x' });
});
it('apnsPayload has the contract shape', () => {
  expect(JSON.parse(apnsPayload({ kind: 'chat', title: 'Chat', body: 'Hello', group: 'chat', i: 41, url: '/chat' }, 3))).toEqual({
    aps: { alert: { title: 'Chat', body: 'Hello' }, sound: 'default', 'thread-id': 'chat', badge: 3, category: 'CHAT_REPLY' },
    dispatch: { kind: 'chat', i: 41, url: '/chat' } });
  const t = JSON.parse(apnsPayload({ kind: 'role', title: 'x', body: 'y', group: 'account', terminalId: '', sessionId: 's1' }, 0));
  expect(t.aps.category).toBeUndefined(); expect(t.dispatch).toEqual({ kind: 'role', sessionId: 's1' });
});
it('a body of 5,000 quote marks, control characters or emoji gives valid JSON of at most 4096 bytes', () => {
  for (const ch of ['"', '\u0001', '😀']) {
    const p = apnsPayload({ kind: 'notify', title: 'T'.repeat(500), body: ch.repeat(5000), group: 'thread:t1' }, 0);
    expect(Buffer.byteLength(p)).toBeLessThanOrEqual(4096);
    const body: string = JSON.parse(p).aps.alert.body;
    expect(body.length).toBeGreaterThan(0); expect(body.isWellFormed()).toBe(true);   // no half of an emoji
  }
});

// src/push/service.test.ts  (new PushService(db, { vapidDir, send: web, apns: { key: () => key, send: apns, deviceKnown, badge: () => 2 } }); web sub 'w1'; APNs devices 'a1' (TOKEN) and 'a2' (TOKEN2))
it('one notification goes to Web Push and to APNs, with the same presence rule', async () => {
  push.setPresence('a2', true, 't1');
  await push.notifyThread({ terminalId: 't1', sessionId: 's1', title: 'P · T', body: 'Completed its task' });
  expect(webSent).toHaveLength(1);
  expect(apnsSent.map((m) => m.token)).toEqual([TOKEN]);
  expect(apnsSent[0].collapseId).toBeUndefined();
  expect(JSON.parse(apnsSent[0].payload)).toMatchObject({ aps: { 'thread-id': 'thread:t1', badge: 2 }, dispatch: { kind: 'thread', terminalId: 't1', sessionId: 's1' } });
});
it('a usage warning has its tag as the collapse id; a plugin push has the group plugin:<id>', async () => { /* notifyAccount tag 'usage-claude-5h' → collapseId 'usage-claude-5h', kind 'account', thread-id 'account'; notifyPlugin 'coach' → thread-id 'plugin:coach', collapseId 'plugin:coach' */ });
it('roles send kind role and sharing sends kind share', async () => { /* notifyThread({ ..., kind: 'role' }) → dispatch.kind 'role'; the same for 'share' */ });
it("Apple's 410 and BadDeviceToken remove the row; another failure keeps the row and logs the reason only", async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  answers = { [TOKEN]: { ok: false, status: 410, reason: 'Unregistered' }, [TOKEN2]: { ok: false, status: 429, reason: 'TooManyRequests' } };
  await push.notifyAccount({ title: 'a', body: 'b', tag: 't' });
  expect(apnsDb.list(db).map((d) => d.deviceId)).toEqual(['a2']);
  const logged = JSON.stringify(warn.mock.calls);
  expect(logged).toContain('TooManyRequests'); expect(logged).not.toContain(TOKEN2); expect(logged).not.toContain('PRIVATE KEY');
  /* then: answers[TOKEN2] = { ok: false, status: 400, reason: 'BadDeviceToken' } → list is [] */
});
it('with no key, APNs devices get nothing and Web Push still works', async () => { /* key = null → apnsSent [] and webSent length 1 */ });
it('a device that the device store does not know gets nothing, and its row goes', async () => { /* deviceKnown = (id) => id !== 'a1' → apnsSent tokens [TOKEN2]; list → ['a2'] */ });
it('a slow or broken APNs send does not hold the Web Push send or the other devices', async () => {
  /* the send for TOKEN waits on a promise that the test resolves last; the send for TOKEN2 throws */
  const done = push.notifyAccount({ title: 'a', body: 'b', tag: 't' });
  await vi.waitFor(() => { expect(webSent).toHaveLength(1); expect(apnsStarted).toEqual([TOKEN, TOKEN2]); });
  release(); await expect(done).resolves.toBeUndefined();
});

// src/routes/push-apns.test.ts
it('POST /test with no key answers 409 apns_not_configured', async () => { /* 409 { error: 'apns_not_configured' } */ });
it('POST /test sends to every APNs device, ignores presence, and answers sent and failed', async () => {
  /* key set; devices a1, a2; a1 reported the foreground; the send for a2 answers BadDeviceToken */
  expect(r.body).toEqual({ sent: 1, failed: [{ deviceId: 'a2', reason: 'BadDeviceToken' }] });
  expect(JSON.parse(apnsSent[0].payload)).toMatchObject({ aps: { alert: { title: 'Dispatch', body: 'Test notification' } }, dispatch: { kind: 'account' } });
  expect(r.text).not.toContain(TOKEN2);
});
```

- [ ] **Step 2: Run to verify the failure**

Run: `core src/push/note.test.ts src/push/service.test.ts src/routes/push-apns.test.ts`. Expected: FAIL (`./note.js` missing; the constructor has no `apns`).

- [ ] **Step 3: Write `push/note.ts`**

`apnsPayload` clips the title to 200 code points and the body to 1,000 code points, then, while the JSON is over 4096 bytes, removes one quarter of the body's code points. Clip on code points (`Array.from`), never inside a surrogate pair.

- [ ] **Step 4: Change `PushService`**: each `notify*` method builds a `PushNote` and calls `fanOut(note, skip)`; add `sendApnsTest`. Export `inboxUnreadTotal` from `routes/inbox.ts` and make the `/inbox/unread` route use it.
- [ ] **Step 5: Add the `/test` route and its business row; pass `kind` in `roles/service.ts` and `share/service.ts`; wire `daemon/build.ts`**
- [ ] **Step 6: Run to verify the pass**

Run: the command of Step 2 plus `src/push tests/routes/inbox.test.ts tests/routes/plugins-notify.test.ts tests/profile/business-routes.test.ts src/daemon`, then `types`. Expected: PASS; `exit 0`. Each test of `service.test.ts` that existed before this task passes with no change to its assertions.

- [ ] **Step 7: Commit**

```bash
git add packages/core/src/push packages/core/src/roles/service.ts packages/core/src/share/service.ts packages/core/src/routes/inbox.ts packages/core/src/routes/push-apns.ts packages/core/src/routes/push-apns.test.ts packages/core/src/daemon/build.ts packages/core/src/profile/business-routes.ts
git commit -m "feat(push): one fan-out to Web Push and APNs, the APNs payload of each sender, and the test notification"
```

---

### Task 5: Presence with `view: 'chat'` (daemon and web)

**Files:**
- Modify: `packages/core/src/push/service.ts:85-95`, `packages/core/src/routes/push.ts:38-46`
- Create: `packages/web/src/lib/presence.ts`
- Modify: `packages/web/src/App.tsx:179-192`, `packages/web/src/stores/viewing.ts`, `packages/web/src/components/endless/EndlessColumn.tsx:210`, `packages/web/src/api/client.ts:719-723`
- Test: `packages/core/src/push/service.test.ts`, `packages/core/src/routes/push.test.ts`, `packages/web/src/lib/presence.test.ts`

**Interfaces:**
- Consumes: nothing from the tasks before.
- Produces:

```ts
// core push/service.ts
setPresence(deviceId: string, foreground: boolean, activeTerminalId?: string | null, view?: 'chat' | null): void;
chatInForeground(): boolean;       // any entry with foreground, view 'chat' and an age of at most 90 s
// web
api.pushPresence(deviceId: string, foreground: boolean, activeTerminalId?: string | null, view?: 'chat'): Promise<unknown>;
useViewing: { id: string | null; set(id: string | null): void; chat: boolean; setChat(on: boolean): void };
// web lib/presence.ts
export const ACTIVE_WINDOW_MS = 180_000;
export interface PresenceInput { visible: boolean; lastUsedAt: number; now: number; viewingId: string | null; chatOnScreen: boolean }
export interface PresenceReport { foreground: boolean; activeTerminalId: string | null; view?: 'chat' }
export function presenceOf(i: PresenceInput): PresenceReport;
export function startPresence(deps: { send: (r: PresenceReport) => void; now?: () => number }): () => void;
// web lib/push.ts
export function reportPresence(r: PresenceReport): Promise<void>;      // was (foreground, activeTerminalId)
```

Daemon: the route answers `400 {error: "view must be 'chat'"}` for another `view`. `setPresence` removes each entry older than 90 s and keeps at most 200 entries (the oldest goes first).

Web: `presenceOf` gives `foreground = visible && now - lastUsedAt <= ACTIVE_WINDOW_MS`. `startPresence` counts these as use: its own start, and these events on `window`: `pointerdown`, `pointermove`, `keydown`, `wheel`, `touchstart` and `focus`. It sends a report at the start, on each `useViewing` change, on `visibilitychange`, each 60 s (the interval that exists today), and at once when a use arrives after a report that said `foreground: false`. It sends from each browser: the `pushEnabled` guard of `App.tsx:181` goes. `EndlessColumn` calls `setChat(chatOnScreen)` in an effect and `setChat(false)` when it unmounts. `App.tsx` calls `startPresence({ send: (r) => void import('./lib/push').then((m) => m.reportPresence(r)) })`; `reportPresence` in `lib/push.ts:109-111` takes the report and passes its `view` to `api.pushPresence`.

- [ ] **Step 1: Write the failing tests**

```ts
// core src/push/service.test.ts  (vi.useFakeTimers())
it('chatInForeground is true for 90 seconds after a device reports Chat in the foreground', () => {
  push.setPresence('d1', true, 't1'); expect(push.chatInForeground()).toBe(false);
  push.setPresence('d1', true, null, 'chat'); expect(push.chatInForeground()).toBe(true);
  vi.advanceTimersByTime(90_001); expect(push.chatInForeground()).toBe(false);
  push.setPresence('d1', false, null, 'chat'); expect(push.chatInForeground()).toBe(false);
});
it('the presence map holds at most 200 entries', () => { for (let n = 0; n < 300; n++) push.setPresence(`d${n}`, true); expect((push as any).presence.size).toBeLessThanOrEqual(200); });
// core src/routes/push.test.ts
it("POST /presence takes view 'chat' and refuses another view", async () => {
  expect((await request(app).post('/api/push/presence').send({ deviceId: 'd1', foreground: true, view: 'chat' })).status).toBe(200);
  expect(push.chatInForeground()).toBe(true);
  expect((await request(app).post('/api/push/presence').send({ deviceId: 'd1', foreground: true, view: 'inbox' })).status).toBe(400);
});

// web src/lib/presence.test.ts
it.each([
  [{ visible: true, lastUsedAt: 0, now: 180_000, viewingId: 't1', chatOnScreen: false }, { foreground: true, activeTerminalId: 't1' }],
  [{ visible: true, lastUsedAt: 0, now: 180_001, viewingId: 't1', chatOnScreen: true }, { foreground: false, activeTerminalId: null }],
  [{ visible: false, lastUsedAt: 0, now: 1, viewingId: null, chatOnScreen: true }, { foreground: false, activeTerminalId: null }],
  [{ visible: true, lastUsedAt: 0, now: 1, viewingId: null, chatOnScreen: true }, { foreground: true, activeTerminalId: null, view: 'chat' }],
])('presenceOf(%o)', (input, out) => expect(presenceOf(input)).toEqual(out));
it('reports from a browser that has notifications off', () => {
  useSettings.setState({ pushEnabled: false }); useViewing.setState({ id: null, chat: true });
  stop = startPresence({ send, now: () => now });
  expect(send).toHaveBeenLastCalledWith({ foreground: true, activeTerminalId: null, view: 'chat' });
});
it('after 3 minutes with no use it reports the background, and a use reports the foreground at once', () => {
  stop = startPresence({ send, now: () => now });
  now += 181_000; vi.advanceTimersByTime(60_000);
  expect(send).toHaveBeenLastCalledWith({ foreground: false, activeTerminalId: null });
  send.mockClear(); window.dispatchEvent(new Event('pointerdown'));
  expect(send).toHaveBeenCalledTimes(1); expect(send.mock.calls[0][0].foreground).toBe(true);
});
it('the stop function removes the listeners and the interval', () => { /* stop(); pointerdown and 60 s more → send not called */ });
```

- [ ] **Step 2: Run to verify the failure**

Run: `core src/push/service.test.ts src/routes/push.test.ts` and `web src/lib/presence.test.ts`. Expected: FAIL (`chatInForeground` is not a function; `./presence` missing).

- [ ] **Step 3: Change `setPresence`, add `chatInForeground`, change the route**
- [ ] **Step 4: Write `lib/presence.ts`; change `useViewing`, `EndlessColumn`, `api.pushPresence`, `reportPresence` and `App.tsx`**
- [ ] **Step 5: Run to verify the pass**

Run: the commands of Step 2 plus `web src/lib/push.test.ts src/components/endless`, then `types` and `(cd $W/packages/web && npx tsc -b)`. Expected: PASS; no type error.

- [ ] **Step 6: Commit**

```bash
git add packages/core/src/push/service.ts packages/core/src/push/service.test.ts packages/core/src/routes/push.ts packages/core/src/routes/push.test.ts packages/web/src/lib/presence.ts packages/web/src/lib/presence.test.ts packages/web/src/lib/push.ts packages/web/src/App.tsx packages/web/src/stores/viewing.ts packages/web/src/components/endless/EndlessColumn.tsx packages/web/src/api/client.ts
git commit -m "feat(push): presence reports Chat on screen, from each browser, only while the owner uses the page"
```

---

### Task 6: The "Chat replied" sender

**Files:**
- Modify: `packages/core/src/endless/turn-runner.ts:67-118` (`TurnDeps`), `:326-426` (`run`), `:574-607` (`record`), `packages/core/src/endless/service.ts:120-160` and `:422-451`, `packages/core/src/push/service.ts`, `packages/core/src/daemon/build.ts:568-590`
- Test: `packages/core/tests/endless/turn-runner.test.ts`, `packages/core/src/push/service.test.ts`

**Interfaces:**
- Consumes: `PushNote`, the fan-out (Task 4); `chatInForeground` (Task 5).
- Produces:

```ts
// endless/turn-runner.ts
export interface TurnDone { stopped: boolean; error?: string; reply: { i: number; text: string } | null }
TurnDeps.onTurnDone?: (t: TurnDone) => void;
// endless/service.ts
EndlessServiceOptions.onTurnDone?: (t: TurnDone) => void;
// push/service.ts
notifyChat(t: { stopped: boolean; error?: string; reply: { i: number; text: string } | null }): Promise<void>;
```

`TurnRunner` keeps the last `unii` row that `record()` logged in this turn (`:581` and `:595`; `i` is the first piece's `i`, `text` is the whole text) and clears it when a turn starts. In the `finally` of `run()`, after `if (stopped) error = undefined` (`:417`) and before the `endless:turn` emit (`:423`), it calls `onTurnDone` inside `try`/`catch`, for each turn end (a stop and a failure before the process starts included).

`notifyChat` rules (design 6.2 rule 1): `stopped` → nothing. No `error` and no `reply` → nothing. `chatInForeground()` → nothing, for each device. Else title `Chat`; body `Chat stopped with an error` when `error` is set, else the reply text with each run of white space as one space, trimmed, clipped to 140 code points. The note: `{ kind: 'chat', group: 'chat', url: '/chat', i: reply?.i }`, no tag, no skip for one device. Web payload: `{title, body, url: '/chat'}`.

`daemon/build.ts` passes `onTurnDone: (t) => { void pushService.notifyChat(t); }`.

- [ ] **Step 1: Write the failing tests**

```ts
// tests/endless/turn-runner.test.ts  (setup() gains an `onTurnDone` option that fills `done: TurnDone[]`)
it('onTurnDone gives the last reply row of the turn', async () => {
  t.runner.send({ text: 'q', project: null, media: [] }); await settle();
  reply(t, 'first'); reply(t, 'The answer is 42.'); await finish(t);
  const row = [...Array(t.store.count()).keys()].map((i) => t.store.get(i)!).filter((m) => m.kind === 'unii').pop()!;
  expect(done).toEqual([{ stopped: false, reply: { i: row.i, text: 'The answer is 42.' } }]);
});
it('onTurnDone says stopped, with no error, for a turn that the owner stopped', async () => { /* send, settle, reply, runner.stop(), whenIdle → done[0].stopped === true and done[0].error === undefined */ });
it('onTurnDone carries the error of a failed turn, also when the process never started', async () => { /* fake.spawn throws → done toEqual [{ stopped: false, error: expect.any(String), reply: null }] */ });
it('a listener that throws does not stop the endless:turn event', async () => { /* onTurnDone throws → events still end with { type: 'endless:turn', status: 'idle' } */ });
it('a second turn with no reply gives reply null', async () => { /* turn 1 replies; turn 2 ends with a result only → done[1].reply === null */ });

// src/push/service.test.ts
it('Chat replied: title Chat, the first 140 characters, kind chat with the row number', async () => {
  await push.notifyChat({ stopped: false, reply: { i: 7, text: `Line one\n\n${'a'.repeat(200)}` } });
  const p = JSON.parse(apnsSent[0].payload);
  expect(p.aps.alert).toEqual({ title: 'Chat', body: `Line one ${'a'.repeat(131)}` });
  expect(p.aps).toMatchObject({ 'thread-id': 'chat', category: 'CHAT_REPLY' });
  expect(p.dispatch).toEqual({ kind: 'chat', i: 7, url: '/chat' });
  expect(JSON.parse(webSent[0])).toEqual({ title: 'Chat', body: `Line one ${'a'.repeat(131)}`, url: '/chat' });
});
it('a failed turn says "Chat stopped with an error"', async () => { /* { stopped: false, error: 'boom', reply: null } → body 'Chat stopped with an error'; the payload does not contain 'boom' */ });
it('a stopped turn, and a turn with no reply and no error, send nothing', async () => { /* both → webSent [] and apnsSent [] */ });
it('one device with Chat in the foreground silences each device for 90 seconds', async () => {
  push.setPresence('mac', true, null, 'chat');
  await push.notifyChat({ stopped: false, reply: { i: 1, text: 'hi' } });
  expect(webSent).toHaveLength(0); expect(apnsSent).toHaveLength(0);
  vi.advanceTimersByTime(90_001);
  await push.notifyChat({ stopped: false, reply: { i: 2, text: 'hi' } });
  expect(webSent).toHaveLength(1); expect(apnsSent).toHaveLength(2);
});
```

- [ ] **Step 2: Run to verify the failure**

Run: `core tests/endless/turn-runner.test.ts src/push/service.test.ts`. Expected: FAIL (`done` stays empty; `notifyChat` is not a function).

- [ ] **Step 3: Add `TurnDone` and `onTurnDone` to `TurnRunner`; pass it through `EndlessService`**
- [ ] **Step 4: Add `notifyChat`; wire it in `daemon/build.ts`**
- [ ] **Step 5: Run to verify the pass**

Run: `core tests/endless src/push/service.test.ts src/daemon`, then `types`. Expected: PASS; `exit 0`.

- [ ] **Step 6: Commit**

```bash
git add packages/core/src/endless/turn-runner.ts packages/core/src/endless/service.ts packages/core/src/push/service.ts packages/core/src/push/service.test.ts packages/core/src/daemon/build.ts packages/core/tests/endless/turn-runner.test.ts
git commit -m "feat(push): notify when Chat replied or failed; a stop and a foreground Chat send nothing"
```

---

### Task 7: `clientId` on a Chat send

**Files:**
- Modify: `packages/core/src/db/schema.ts` (a migration `'endless-message-client-id'`: `ALTER TABLE endless_messages ADD COLUMN client_id TEXT;`, the pattern of `'endless-message-error'`), `packages/core/src/endless/store.ts:13-27` and `:63-72`, `packages/core/src/endless/log.ts`, `packages/core/src/endless/turn-runner.ts:30-34` and `:313-316`, `packages/core/src/endless/service.ts:866-886`, `packages/core/src/routes/endless.ts:44-50`
- Create (test): `packages/core/tests/endless/client-id.test.ts`
- Test: `packages/core/tests/endless/store.test.ts`, `packages/core/src/routes/endless.test.ts`

**Interfaces:**
- Consumes: nothing from the tasks before.
- Produces:

```ts
EndlessMessage.clientId?: string;  AppendInput.clientId?: string;  LogInput.clientId?: string;  UserInput.clientId?: string;
EndlessStore.hasClientId(clientId: string, sinceMs: number): boolean;        // a row with this client_id and created_at >= sinceMs
export const CLIENT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;                         // endless/service.ts
export const CLIENT_ID_WINDOW_MS = 600_000;
EndlessService.send(body: { text: string; project: string | null; images: ...; files?: ...; voice?: boolean; clientId?: string }): SendDisposition | 'duplicate';
```

Rules:
- `appendLogged` (`endless/log.ts`) puts `clientId` on piece 0 only, as it does for `media`. `toMessage` leaves `clientId` out when the column is null, so `WireMessage` carries it to the event and to `GET /api/endless/messages` with no other change.
- `EndlessService.send` does the checks that exist first (a refused send uses up no id). Then, with a `clientId`: it answers `'duplicate'` when its in-memory map has the id inside the window, or when `store.hasClientId(id, now - CLIENT_ID_WINDOW_MS)` is true. Else it records the id in the map before `this.turns.send(...)`, and removes it again if that call throws. The map drops entries older than the window at each send and holds at most 500.
- The route: a `clientId` that is present and does not match `CLIENT_ID_RE` → `400 {error: 'clientId must be 1 to 64 characters: letters, digits, _ or -'}` with no call to `svc.send`. `'duplicate'` → `200 {ok: true, duplicate: true}`. Any other result → `202 {ok: true}` as today (D4).

- [ ] **Step 1: Write the failing tests**

```ts
// tests/endless/client-id.test.ts  (make() and the beforeEach of tests/endless/reports.test.ts; the broadcaster records into `events`;
//  `now` starts at Date.now() and is behind the service's `now` option. The user row is logged after the 50 ms wait of the turn: wait for the row, `settle()` is too short.)
const logged = (n: number) => vi.waitFor(() => expect(userRows()).toHaveLength(n));
const userRows = () => db.prepare("SELECT text, client_id FROM endless_messages WHERE kind = 'user' ORDER BY i").all() as { text: string; client_id: string | null }[];
const msg = (clientId: string, text = 'hello') => ({ text, project: null, images: [], clientId });

it('the first user row of the message carries the clientId, in the table and in the event', async () => {
  const { svc } = make(); svc.send(msg('c-1')); await logged(1);
  expect(userRows()).toEqual([{ text: 'hello', client_id: 'c-1' }]);
  const ev = events.find((e) => e.type === 'endless:message' && e.message.kind === 'user');
  expect(ev.message.clientId).toBe('c-1');
});
it('a second send with the same clientId starts no turn, also before the first row is logged', async () => {
  const { svc, fake } = make();
  expect(svc.send(msg('c-1'))).not.toBe('duplicate');
  expect(svc.send(msg('c-1'))).toBe('duplicate');                 // no settle between the two
  await logged(1); await settle();
  expect(userRows()).toHaveLength(1); expect(fake.spawned).toHaveLength(1);
});
it('a new service on the same database still knows the clientId (a daemon restart)', async () => {
  const a = make(); a.svc.send(msg('c-1')); await logged(1); await endTurn(a); a.svc.stop();
  expect(make().svc.send(msg('c-1'))).toBe('duplicate');
});
it('after 10 minutes the same clientId is a new message', async () => { /* send, logged(1), endTurn; now += 600_001; send → not 'duplicate'; logged(2) */ });
it('a send that the service refuses does not use up the clientId', () => {
  const { svc } = make();
  expect(() => svc.send(msg('c-2', '  '))).toThrow(UserError);
  expect(svc.send(msg('c-2'))).not.toBe('duplicate');
});
it('a send with no clientId is never a duplicate', () => { /* two equal sends with no clientId → neither is 'duplicate' */ });

// tests/endless/store.test.ts
it('append keeps clientId, and a row with none has no clientId key', () => {
  expect(store.append({ kind: 'user', text: 'x', clientId: 'c-1' }).clientId).toBe('c-1');
  expect(store.get(0)!.clientId).toBe('c-1');
  expect('clientId' in store.append({ kind: 'user', text: 'y' })).toBe(false);
});

// src/routes/endless.test.ts  (the stub svc gets `send: vi.fn()`)
it('send passes clientId and answers 202; a duplicate answers 200 with duplicate true', async () => {
  send.mockReturnValueOnce('started').mockReturnValueOnce('duplicate');
  const a = await request(app).post('/api/endless/send').send({ text: 'hi', project: null, images: [], clientId: 'c-1' });
  expect(a.status).toBe(202); expect(a.body).toEqual({ ok: true });
  expect(send.mock.calls[0][0].clientId).toBe('c-1');
  const b = await request(app).post('/api/endless/send').send({ text: 'hi', project: null, images: [], clientId: 'c-1' });
  expect(b.status).toBe(200); expect(b.body).toEqual({ ok: true, duplicate: true });
});
it.each(['', 'a'.repeat(65), 'has space', 'é', 7])('refuses the clientId %j with 400 and does not call send', async (clientId) => {
  expect((await request(app).post('/api/endless/send').send({ text: 'hi', project: null, images: [], clientId })).status).toBe(400);
  expect(send).not.toHaveBeenCalled();
});
```

- [ ] **Step 2: Run to verify the failure**

Run: `core tests/endless/client-id.test.ts tests/endless/store.test.ts src/routes/endless.test.ts`. Expected: FAIL (`client_id` is no column; the answer is always 202).

- [ ] **Step 3: Add the migration; carry `clientId` through `store.ts`, `log.ts` and `turn-runner.ts`; add `hasClientId`**
- [ ] **Step 4: Add the duplicate check to `EndlessService.send` and the three answers to the route**
- [ ] **Step 5: Run to verify the pass**

Run: `core tests/endless src/routes/endless.test.ts tests/routes/endless.test.ts src/db`, then `types`. Expected: PASS; `exit 0`.

- [ ] **Step 6: Commit**

```bash
git add packages/core/src/db/schema.ts packages/core/src/endless/store.ts packages/core/src/endless/log.ts packages/core/src/endless/turn-runner.ts packages/core/src/endless/service.ts packages/core/src/routes/endless.ts packages/core/src/routes/endless.test.ts packages/core/tests/endless/client-id.test.ts packages/core/tests/endless/store.test.ts
git commit -m "feat(chat): a send takes a clientId; the same id inside 10 minutes starts no second turn"
```

---

### Task 8: The `notify` tool

**Files:**
- Create: `packages/core/src/push/thread-notify.ts`, `packages/core/src/routes/notify.ts`
- Modify: `packages/core/src/push/notify.ts:28-30` (export the title helper and use it), `packages/core/src/push/service.ts`, `packages/core/src/endless/service.ts` (beside `noteLimit`, `:767-776`), `packages/core/src/overseer/agency-mcp.ts` (`TOOLS` after `report_status`, `:443-467`; a function beside `reportStatus`, `:1069-1078`; the switch of `callTool`, `:1278-1331`), `packages/core/src/roles/role-policy.ts:30-33`, `packages/core/src/server-routes.ts:89-170` and `:218`, `packages/core/src/daemon/build.ts`, `packages/core/src/profile/business-routes.ts:194`, `packages/core/tests/auth/route-policy-completeness.test.ts:18-87`
- Test: `packages/core/src/push/thread-notify.test.ts`, `packages/core/src/routes/notify.test.ts`, `packages/core/src/push/service.test.ts`, `packages/core/tests/endless/reports.test.ts`, `packages/core/tests/overseer/agency-mcp.test.ts:36-44`

**Interfaces:**
- Consumes: `PushNote`, the fan-out (Task 4).
- Produces:

```ts
// push/notify.ts
export function threadPushTitle(db: Database.Database, terminalId: string): { title: string; label: string; sessionId: string } | null;   // `<project> · <label>`; the bare label when the project has no name
// push/thread-notify.ts
export const NOTIFY_LIMIT = 6;  export const NOTIFY_WINDOW_MS = 3_600_000;  export const NOTIFY_TEXT_MAX = 500;
export function cleanNoticeText(raw: unknown): string | null;
export type NotifyOutcome = { ok: true } | { ok: false; status: 400 | 404 | 429; error: 'bad_text' | 'not_found' | 'rate_limited'; message: string };
export interface ThreadNotifier { notify(terminalId: string, text: unknown): NotifyOutcome }
export function createThreadNotifier(deps: { db: Database.Database; push: Pick<PushService, 'notifyNotice'>;
  logNotice: (terminalId: string, text: string) => number | null; now?: () => number }): ThreadNotifier;
// push/service.ts
notifyNotice(t: { terminalId: string; sessionId: string; title: string; text: string; i?: number }): Promise<void>;
// endless/service.ts
logNotice(terminalId: string, text: string): number | null;    // the row's i; null when Chat is not ready or the thread is unknown
// routes/notify.ts
export function createNotifyRouter(notifier: ThreadNotifier): Router;   // POST /terminals/:terminalId/notify, mounted at /api
```

Rules:
- `cleanNoticeText`: not a string → `null`. Replace each run of line breaks, C0 and C1 control characters, DEL, and the format characters U+200B to U+200F, U+202A to U+202E, U+2066 to U+2069 and U+FEFF with one space. Trim. Empty or more than 500 code points → `null`.
- `notify`: unknown thread → `not_found` (`thread not found`). Bad text → `bad_text` (`text must be 1 to 500 characters.`). The seventh accepted call of one thread inside `NOTIFY_WINDOW_MS` → `rate_limited` (`This thread sent 6 notices in the last hour. That is the limit. Try again later.`). A refused call does not count. The count is in memory, one list of times for each thread, and a list with no time left is deleted. Then: `i = logNotice(...)`, and `void push.notifyNotice({ terminalId, sessionId, title, text, ...(i === null ? {} : { i }) })`.
- `logNotice` logs `{ kind: 'work', text: '[<thread label>] notice: <text>', project: <session id>, ref: terminalId }` and calls no `turns.deliver` (it starts no turn).
- `notifyNotice`: kind `notify`, group `thread:<terminalId>`, body the text, web payload `{title, body, terminalId, sessionId}`, no tag. It skips a device that views this thread in the foreground (the thread bell rule).
- The route: `keyRoute({ thread: selfRule, roleRun: selfRule })`, then `requireOwnerProof` (D11). `200 {ok: true}`, or the outcome's status with `{error, message}`. Business row: `` [`POST ${T}/notify`]: allow(THREAD) ``. Add `'POST /api/terminals/:terminalId/notify'` to `EXPECTED_KEY_ROUTES`.
- The MCP tool, exact copy. Name `notify`. Description: `Send the owner one short notification on their phone, and one line in Chat's log. Use it only when the owner asked to be told about something (for example "tell me when the build is done"). Do not use it for a status report or for a question: report_status does that. Limit: 6 in one hour for each thread.` Input schema: `{ type: 'object', properties: { text: { type: 'string', description: 'What to tell the owner: 1 to 500 characters of plain text.' } }, required: ['text'] }`. The function calls `requireSelf('notify')`, refuses a text that is not 1 to 500 characters after trim with `text must be 1 to 500 characters.`, then posts `{ text }` to `/api/terminals/<self>/notify`. `callTool` returns the text `Sent.` as it is (the pattern of `ledger_show`), not as JSON.
- Add `'notify'` to `ROLE_DISPATCH_TOOLS_ALLOWED`. Do not change `overseer/prompts.ts`.
- `daemon/build.ts` makes the notifier with `logNotice: (id, text) => endless.logNotice(id, text)` from the service it constructs at `:568-590`, not from the `opts.endless` stand-in.

- [ ] **Step 1: Write the failing tests**

```ts
// src/push/thread-notify.test.ts  (db with session 's1' named 'salsify' and thread 't1' labelled 'Fix login'; push and logNotice record into `pushed` and `logged`; logNotice returns 12)
it("sends the notice with the daemon's title and logs the Chat row", () => {
  expect(n.notify('t1', '  Build is done  ')).toEqual({ ok: true });
  expect(pushed).toEqual([{ terminalId: 't1', sessionId: 's1', title: 'salsify · Fix login', text: 'Build is done', i: 12 }]);
  expect(logged).toEqual([['t1', 'Build is done']]);
});
it('a project with no name gives the bare label as the title', () => { /* session name '' → title 'Fix login' */ });
it.each([
  ['', null], ['   ', null], ['\n\t', null], ['a'.repeat(501), null], [42, null], [{ text: 'x', title: 'Chat' }, null],
  ['a\r\nb\u0000c‮', 'a b c'], ['a'.repeat(500), 'a'.repeat(500)], ['  two  words  ', 'two  words'],
])('cleanNoticeText(%j)', (raw, out) => expect(cleanNoticeText(raw)).toBe(out));
it('the seventh notice inside one hour is refused, and a place is free again after the hour', () => {
  for (let k = 0; k < 6; k++) { expect(n.notify('t1', `n${k}`)).toEqual({ ok: true }); now += 60_000; }
  expect(n.notify('t1', 'seven')).toEqual({ ok: false, status: 429, error: 'rate_limited', message: 'This thread sent 6 notices in the last hour. That is the limit. Try again later.' });
  expect(n.notify('t3', 'another thread')).toEqual({ ok: true });
  now += 3_600_000 - 6 * 60_000 + 1;
  expect(n.notify('t1', 'eight')).toEqual({ ok: true });
  expect(pushed.filter((p) => p.terminalId === 't1')).toHaveLength(7);
});
it('a refused text does not count toward the limit', () => { /* 10 × notify('t1', '') → bad_text; then 6 good ones are ok */ });
it('the notice is still sent when Chat is not ready', () => { /* logNotice returns null → ok, and 'i' is not a key of pushed[0] */ });
it('an unknown thread answers not_found and sends nothing', () => { /* notify('nope', 'x') → { ok: false, status: 404, error: 'not_found', message: 'thread not found' } */ });

// src/push/service.test.ts
it('a notice: kind notify, the group of its thread, and the thread presence rule', async () => {
  push.setPresence('a2', true, 't1');
  await push.notifyNotice({ terminalId: 't1', sessionId: 's1', title: 'salsify · Fix login', text: 'Build is done', i: 12 });
  expect(apnsSent.map((m) => m.token)).toEqual([TOKEN]);
  const p = JSON.parse(apnsSent[0].payload);
  expect(p.aps).toMatchObject({ alert: { title: 'salsify · Fix login', body: 'Build is done' }, 'thread-id': 'thread:t1' });
  expect(p.aps.category).toBeUndefined();
  expect(p.dispatch).toEqual({ kind: 'notify', i: 12, terminalId: 't1', sessionId: 's1' });
  expect(JSON.parse(webSent[0])).toEqual({ title: 'salsify · Fix login', body: 'Build is done', terminalId: 't1', sessionId: 's1' });
});

// tests/endless/reports.test.ts
it('logNotice writes a work row with the thread as ref and starts no turn', async () => {
  const { svc, fake } = make(); await settle();
  const i = svc.logNotice('t1', 'Build is done');
  expect(works()).toEqual([{ i, text: '[Fix login] notice: Build is done', project: 's1', ref: 't1' }]);
  await flush(); expect(fake.spawned).toHaveLength(0);
});

// src/routes/notify.test.ts
it('answers 200 ok, and the outcome of a refusal with its status', async () => { /* bare app + a stub notifier: ok → 200 { ok: true }; rate_limited → 429 { error: 'rate_limited', message } */ });
it("a thread key may notify for its own thread only", async () => {
  /* kit() as in tests/routes/inbox.test.ts: threads T1 and T2, a key minted for T1 */
  expect((await post('/api/terminals/T1/notify', key, { text: 'x' })).status).toBe(200);
  expect((await post('/api/terminals/T2/notify', key, { text: 'x' })).status).toBe(403);
});

// tests/overseer/agency-mcp.test.ts  (the list at :36-44 gains 'notify'; toHaveLength(31))
it('notify posts the text to the thread\'s own route and answers "Sent."', async () => {
  const r = await callTool('notify', { text: 'Build is done' });
  expect(r).toEqual({ content: [{ type: 'text', text: 'Sent.' }] });
  /* fetch was called with POST <DISPATCH_API>/api/terminals/<DISPATCH_TERMINAL>/notify and the body {"text":"Build is done"} */
});
it('notify gives the limit message as an error text', async () => { /* fetch → 429 {"error":"rate_limited","message":"This thread sent 6 notices in the last hour. That is the limit. Try again later."} → isError true, the text contains 'That is the limit' */ });
it('notify refuses an empty text with no call to the daemon', async () => { /* callTool('notify', { text: ' ' }) → isError true; fetch not called for /notify */ });
```

- [ ] **Step 2: Run to verify the failure**

Run: `core src/push/thread-notify.test.ts src/routes/notify.test.ts src/push/service.test.ts tests/endless/reports.test.ts tests/overseer/agency-mcp.test.ts`. Expected: FAIL (modules missing; the tool list has 30 names).

- [ ] **Step 3: Export `threadPushTitle`; write `push/thread-notify.ts`; add `notifyNotice` and `logNotice`**
- [ ] **Step 4: Write the route, mount it, add the business row and the key-route name; wire `daemon/build.ts`**
- [ ] **Step 5: Add the MCP tool and the role allowlist entry**
- [ ] **Step 6: Run to verify the pass**

Run: the command of Step 2 plus `tests/auth tests/profile tests/roles src/roles src/push/notify.test.ts`, then `types`. Expected: PASS; `exit 0`. A test that pins the role tool list changes by the one name `notify`.

- [ ] **Step 7: Commit**

```bash
git add packages/core/src/push packages/core/src/routes/notify.ts packages/core/src/routes/notify.test.ts packages/core/src/endless/service.ts packages/core/src/overseer/agency-mcp.ts packages/core/src/roles/role-policy.ts packages/core/src/server-routes.ts packages/core/src/daemon/build.ts packages/core/src/profile/business-routes.ts packages/core/tests
git commit -m "feat(threads): a notify tool: one notification with the daemon's title and one line in Chat's log, 6 an hour"
```

---

### Task 9: The Inbox sender

**Files:**
- Modify: `packages/core/src/routes/plugins.ts:273-290` (`AssistLimitsDeps`) and `:398-409`, `packages/core/src/server-routes.ts:235-242`, `packages/core/src/push/service.ts`
- Create (test): `packages/core/tests/routes/inbox-notify.test.ts`
- Test: `packages/core/src/push/service.test.ts`

**Interfaces:**
- Consumes: the fan-out, `BuildDaemonOptions.apnsSend`, `inboxUnreadTotal` (Task 4); `DaemonServices.apnsKeys` (Task 2); `apnsDb.upsert` (Task 3).
- Produces:

```ts
AssistLimitsDeps.onInboxDrop?: (drop: { dropId: string; title: string }) => void;   // routes/plugins.ts
PushService.notifyInbox(t: { dropId: string; title: string }): Promise<void>;
```

Rules:
- In the `PUT /plugins/:id/data/:key` route, before `setDoc`: `fresh` is true when the plugin is `previews`, the key starts with `preview:`, and `pluginData.getDoc` finds no doc with that key. After the write and the broadcast, when `fresh`, call `onInboxDrop({ dropId: key.slice('preview:'.length), title: typeof value.title === 'string' ? value.title : '' })` inside `try`/`catch`. The route reads only `title` from the value: never `text`, never `note`.
- `notifyInbox`: title `Inbox`. Body: the title with each run of white space as one space, trimmed, clipped to 140 code points; `New item` when that is empty. Kind `inbox`, group `inbox`, `dropId`, no tag. Each device gets it (no skip). Web payload: `{title: 'Inbox', body}`.
- `server-routes.ts` passes `onInboxDrop: (d) => { void d.pushService.notifyInbox(d) }` (name the two variables apart).
- A voice send (`voice/hub.ts:117`) writes its doc directly and sends no notification (D10).

- [ ] **Step 1: Write the failing tests**

```ts
// tests/routes/inbox-notify.test.ts  (kit({ bundledDir: path.join(REPO, 'packages/plugins'), apnsSend: async (_k, m) => { apnsSent.push(m); return { ok: true }; } });
//  k.daemon.services.apnsKeys.set(GOOD); apnsDb.upsert(k.db, { deviceId: 'a1', token: TOKEN, environment: 'sandbox', label: null }))
const put = (key: string, value: unknown) => request(k.daemon.app).put(`/api/plugins/previews/data/${key}`).send({ value });

it('a new Inbox item sends one notification, and a later write of the same item sends none', async () => {
  await put('preview:d1', { id: 'd1', title: 'Sales by region', kind: 'table', createdAt: '2026-12-08T00:00:00.000Z', seenAt: null });
  await vi.waitFor(() => expect(apnsSent).toHaveLength(1));
  expect(JSON.parse(apnsSent[0].payload)).toEqual({
    aps: { alert: { title: 'Inbox', body: 'Sales by region' }, sound: 'default', 'thread-id': 'inbox', badge: 1 },
    dispatch: { kind: 'inbox', dropId: 'd1' } });
  await put('preview:d1', { id: 'd1', title: 'Sales by region', kind: 'table', createdAt: '2026-12-08T00:00:00.000Z', seenAt: '2026-12-08T00:01:00.000Z' });
  await new Promise((r) => setImmediate(r));
  expect(apnsSent).toHaveLength(1);
});
it('a write to another key of the Inbox plugin sends none', async () => { /* put('settings', { a: 1 }) → apnsSent [] */ });
it('a secret item never puts its value or its note in the notification', async () => {
  await put('preview:s1', { id: 's1', kind: 'secret', title: 'API key', text: 'tok-very-secret-123456', note: 'NOTE-for-the-owner', createdAt: '2026-12-08T00:00:00.000Z', seenAt: null });
  await vi.waitFor(() => expect(apnsSent).toHaveLength(1));
  expect(apnsSent[0].payload).not.toContain('tok-very-secret-123456');
  expect(apnsSent[0].payload).not.toContain('NOTE-for-the-owner');
  expect(JSON.parse(apnsSent[0].payload).aps.alert.body).toBe('API key');
});

// src/push/service.test.ts
it('Inbox: each device gets it, also one that has a thread or Chat in the foreground; an empty title says "New item"', async () => {
  push.setPresence('a1', true, null, 'chat'); push.setPresence('a2', true, 't1');
  await push.notifyInbox({ dropId: 'd1', title: '  ' });
  expect(apnsSent).toHaveLength(2); expect(JSON.parse(webSent[0])).toEqual({ title: 'Inbox', body: 'New item' });
});
```

- [ ] **Step 2: Run to verify the failure**

Run: `core tests/routes/inbox-notify.test.ts src/push/service.test.ts`. Expected: FAIL (`apnsSent` stays empty; `notifyInbox` is not a function).

- [ ] **Step 3: Add `notifyInbox`**
- [ ] **Step 4: Add `onInboxDrop` to the route and wire it in `server-routes.ts`**
- [ ] **Step 5: Run to verify the pass**

Run: `core tests/routes/inbox-notify.test.ts tests/routes/inbox.test.ts tests/routes/plugins-data.test.ts src/push/service.test.ts`, then `types`. Expected: PASS; `exit 0`.

- [ ] **Step 6: Commit**

```bash
git add packages/core/src/routes/plugins.ts packages/core/src/server-routes.ts packages/core/src/push/service.ts packages/core/src/push/service.test.ts packages/core/tests/routes/inbox-notify.test.ts
git commit -m "feat(push): a new Inbox item sends a notification with its title only"
```

---

### Task 10: The text switch, the "iPhone app" card, and the device names

**Files:**
- Modify (core): `packages/core/src/limits/gauge-settings.ts:7-16`, `packages/core/src/routes/usage-limit-settings.ts`, `packages/core/src/push/service.ts`, `packages/core/src/daemon/build.ts:509`, `packages/core/src/push/label.ts`, `packages/core/src/auth/devices.ts:64-82`
- Create (web): `packages/web/src/components/settings/IphoneAppCard.tsx`, `packages/web/src/components/settings/IphoneAppCard.test.tsx`
- Modify (web): `packages/web/src/components/settings/NotificationsSection.tsx`, `packages/web/src/components/settings/UsageLimitsSection.tsx` (the hook `useUsageLimitSettings`, about `:29-71`), `packages/web/src/api/client.ts:289-290`, `packages/web/src/api/types.ts:713`
- Test: `packages/core/src/push/service.test.ts`, `packages/core/src/push/label.test.ts`, `packages/core/src/auth/devices.test.ts`, the test file of `gauge-settings.ts` and of `routes/usage-limit-settings.ts` (find them with `grep -rl "pushOnWarn" packages/core/src packages/core/tests`), `packages/web/src/components/settings/NotificationsSection.test.tsx`

**Interfaces:**
- Consumes: `notifyChat` (Task 6), `notifyNotice` (Task 8), the routes of Tasks 2 and 4.
- Produces:

```ts
// core and web
interface UsageLimitSettings { warnPercent: number; pushOnWarn: boolean; notificationText: boolean }   // default true
// core push/service.ts
constructor opts.showText?: () => boolean;       // default: () => true
// web api/types.ts and api/client.ts
export interface ApnsKeyInfo { configured: boolean; keyId?: string; teamId?: string; bundleId?: string }
export interface ApnsTestResult { sent: number; failed: { deviceId: string; reason: string }[] }
api.getApnsKey(): Promise<ApnsKeyInfo>;
api.setApnsKey(k: { keyId: string; teamId: string; bundleId: string; key: string }): Promise<ApnsKeyInfo>;
api.deleteApnsKey(): Promise<void>;
api.testApns(): Promise<ApnsTestResult>;
```

Core rules:
- `sanitize` reads `notificationText` as `raw.notificationText !== false`. The `PUT` takes a boolean, else `400 {error: 'notificationText must be a boolean'}`. The empty-patch message becomes `warnPercent, pushOnWarn or notificationText is required`.
- `daemon/build.ts` passes `showText: () => gaugeSettings.get(db).notificationText`.
- With `showText()` false: the body of a Chat reply is `Chat replied`, and the body of a notice is `Sent you a notice`. `Chat stopped with an error` and each other sender do not change (D15). The Chat log row of a notice keeps its text.
- Both name functions answer `iPhone app` for a user agent that matches `/^Dispatch-iOS\//`, before each other test.

Web rules and exact copy:
- `IphoneAppCard` is one `SettingsGroup` with the title `iPhone app` and the footer `The key is from your Apple developer account (Keys, Apple Push Notifications service). Dispatch keeps it on this computer only.` It renders nothing when `api.getApnsKey()` fails.
- A status row `APNs key`: `StatusMark tone="accent"` `Saved` with the hint `Key <keyId> · Team <teamId> · <bundleId>`, or `StatusMark tone="muted"` `Not set`.
- Fields in the row's children, full width, with these `aria-label`s: `Key ID`, `Team ID`, `Bundle ID` (inputs with `fieldFor(isMobile)`), and `Key file text` (a `textarea`, placeholder `-----BEGIN PRIVATE KEY-----`). `Button variant="primary" size="sm"` `Save key`, disabled until each of the four has text. After a save the card clears the `Key file text` field and shows the new status. A `400` shows the daemon's `message`.
- `Button variant="danger" size="sm"` `Remove key`, only when a key is saved.
- A row `Test notification` with a `Button` `Send a test` and the Phosphor icon `PaperPlaneTilt`. The result line: `Sent to 1 device.` or `Sent to N devices.`; with failures add ` N failed: <reasons, comma separated>.`; with `sent: 0` and no failure: `No iPhone is registered yet. Open the app one time.`; on `409`: `Save a key first.`
- `NotificationsSection` renders, after `<UsageAlertGroup />`: a `SettingsGroup` `Message text` with one switch row, label `Show message text in notifications`, hint `Off: a notification says only that Chat replied or that a thread sent a notice. On: the text passes through Apple's push servers and the browser's push servers.`, then `<IphoneAppCard />`, then `<PushSubscriptionsList />`.
- `useUsageLimitSettings` keeps `notificationText` when the `usage-limits` broadcast installs `{ warnPercent, pushOnWarn }`.
- `PushSubscriptionsList` needs no change: `deviceIcon` matches `iphone` in the label `iPhone app`.

- [ ] **Step 1: Write the failing tests**

```ts
// core src/push/service.test.ts   (showText: () => show)
it('with the text switch off, a Chat reply says "Chat replied" and a notice says "Sent you a notice"', async () => {
  show = false;
  await push.notifyChat({ stopped: false, reply: { i: 7, text: 'The secret plan' } });
  await push.notifyNotice({ terminalId: 't1', sessionId: 's1', title: 'salsify · Fix login', text: 'The secret plan', i: 8 });
  expect(apnsSent.filter((m) => m.token === TOKEN).map((m) => JSON.parse(m.payload).aps.alert.body)).toEqual(['Chat replied', 'Sent you a notice']);
  expect(JSON.stringify([apnsSent, webSent])).not.toContain('The secret plan');
});
it('with the text switch off, a failed turn and a thread bell keep their text', async () => { /* 'Chat stopped with an error'; 'Completed its task' */ });
// core src/push/label.test.ts and src/auth/devices.test.ts
it.each(['Dispatch-iOS/1.0 (iPhone)', 'Dispatch-iOS/12.3.1 (iPhone)'])('%s is the iPhone app', (ua) => expect(deviceLabelFromUserAgent(ua)).toBe('iPhone app'));   // and deviceNameFromUserAgent(ua)
// core, the settings tests
it('notificationText is true by default, and PUT takes a boolean only', async () => { /* GET → notificationText true; PUT { notificationText: false } → false; PUT { notificationText: 'no' } → 400 */ });
```

```tsx
// web IphoneAppCard.test.tsx
it('shows the saved key ids and holds no key text', async () => {
  vi.spyOn(api, 'getApnsKey').mockResolvedValue({ configured: true, keyId: 'ABC1234DEF', teamId: 'TEAM123456', bundleId: 'com.example.dispatch' });
  render(<IphoneAppCard />);
  expect(await screen.findByText(/ABC1234DEF/)).toBeInTheDocument();
  expect(screen.getByLabelText('Key file text')).toHaveValue('');
});
it('Save key is disabled until the four fields have text; it sends them and then clears the key field', async () => {
  /* getApnsKey → { configured: false }; type the four fields; click Save key */
  expect(setApnsKey).toHaveBeenCalledWith({ keyId: 'ABC1234DEF', teamId: 'TEAM123456', bundleId: 'com.example.dispatch', key: 'PEM-TEXT' });
  await waitFor(() => expect(screen.getByLabelText('Key file text')).toHaveValue(''));
});
it('Send a test says how many devices got it and why one failed', async () => {
  vi.spyOn(api, 'testApns').mockResolvedValue({ sent: 1, failed: [{ deviceId: 'd2', reason: 'BadDeviceToken' }] });
  /* click Send a test */ expect(await screen.findByText('Sent to 1 device. 1 failed: BadDeviceToken.')).toBeInTheDocument();
});
it('shows nothing when the daemon refuses the route', async () => { /* getApnsKey rejects → queryByRole('group', { name: 'iPhone app' }) is null */ });
// web NotificationsSection.test.tsx  (the beforeEach mock of getUsageLimitSettings gains notificationText: true; add a getApnsKey mock)
it('the text switch saves notificationText and keeps its value when a usage-limits broadcast arrives', async () => {
  const save = vi.spyOn(api, 'setUsageLimitSettings').mockResolvedValue({ warnPercent: 85, pushOnWarn: true, notificationText: false });
  render(<NotificationsSection />);
  fireEvent.click(await screen.findByRole('switch', { name: 'Show message text in notifications' }));
  expect(save).toHaveBeenCalledWith({ notificationText: false });
  /* then put a summary with warnPercent 85 and pushOnWarn true into useUsageLimits, as the tests of UsageLimitsSection do */
  await waitFor(() => expect(screen.getByRole('switch', { name: 'Show message text in notifications' })).toHaveAttribute('aria-checked', 'false'));
});
```

- [ ] **Step 2: Run to verify the failure**

Run: `core src/push src/auth/devices.test.ts src/limits src/routes` and `web src/components/settings`. Expected: FAIL (the bodies still hold the text; `IphoneAppCard` missing).

- [ ] **Step 3: Core: the setting, the route, `showText`, the two name functions**
- [ ] **Step 4: Web: the types, the four client functions, the hook, `IphoneAppCard`, `NotificationsSection`**
- [ ] **Step 5: Run to verify the pass**

Run: the commands of Step 2, then `types` and `(cd $W/packages/web && npx tsc -b)`. Expected: PASS; no type error.

- [ ] **Step 6: Commit**

```bash
git add packages/core/src/limits packages/core/src/routes/usage-limit-settings.ts packages/core/src/push packages/core/src/auth/devices.ts packages/core/src/auth/devices.test.ts packages/core/src/daemon/build.ts packages/core/tests packages/web/src/components/settings packages/web/src/api/client.ts packages/web/src/api/types.ts
git commit -m "feat(settings): the iPhone app card (APNs key, test), a switch for message text, and the app's device name"
```

---

### Task 11: Capabilities and documents

**Files:**
- Modify: `packages/core/src/platform/capabilities.ts:2-60`, `packages/core/src/platform/capabilities.test.ts:8`, `docs/headless-api.md:30-58` and a new section 14 at the end, `docs/security.md:112` (the section "Phone notifications"), the appendix of this plan
- Test: `packages/core/src/platform/capabilities.test.ts`

**Interfaces:**
- Consumes: the routes and tools of Tasks 2 to 8.
- Produces: `BOX_CAPABILITIES` ends with `'apns-v1', 'notify-v1', 'chat-client-id'`.

- [ ] **Step 1: Write the failing tests** (the style of the tests that are in the file: each one proves its claim against the tree)

```ts
// line 8: the exact list gains 'apns-v1', 'notify-v1', 'chat-client-id' at the end
test('apns-v1: the key routes and the device routes exist', () => {
  for (const r of ['GET /api/push/apns', 'PUT /api/push/apns', 'DELETE /api/push/apns', 'POST /api/push/apns/test', 'POST /api/push/apns/devices', 'DELETE /api/push/apns/devices']) expect(BUSINESS_ROUTES[r], r).toBeDefined();
});
test('notify-v1: the tool and its route exist', () => {
  expect(TOOLS.some((t) => t.name === 'notify')).toBe(true);
  expect(BUSINESS_ROUTES['POST /api/terminals/:terminalId/notify']).toBeDefined();
});
test('chat-client-id: a logged row keeps its client id', () => {
  const db = new Database(':memory:'); initSchema(db);
  expect(new EndlessStore(db).append({ kind: 'user', text: 'x', clientId: 'c-1' }).clientId).toBe('c-1');
});
```

- [ ] **Step 2: Run to verify the failure**

Run: `core src/platform/capabilities.test.ts`. Expected: FAIL at the list of line 8.

- [ ] **Step 3: Add the three names and one comment block for each to `platform/capabilities.ts`**

- [ ] **Step 4: Write the documents**

- `docs/headless-api.md`: three rows in the capability table of section 1, and a new section "14. Notifications for a native app". The section holds, from the Contract of this plan with no change of meaning: the six APNs routes with each body, answer and refusal (`device_required`, `bad_token`, `bad_environment`, `bad_apns_key`, `apns_not_configured`); the APNs payload and its groups; `view: 'chat'` on presence and the 90-second rule; `clientId` on a send with the `202` and `200` answers; the `notify` tool and `POST /api/terminals/:terminalId/notify` with its limit; `notificationText` in `/api/settings/usage-limits`; `deviceId` in `GET /api/whoami`.
- `docs/security.md`, "Phone notifications": the APNs hosts; `apns.json` (0600, never served); a device token belongs to a signed-in device and goes with it; text passes through Apple unless the owner turns the switch off; a thread cannot set a title.

- [ ] **Step 5: Check each fact of the appendix "Facts for the release note and for docs/ios-app.md" against the code, and correct the appendix in this file where the code is different**

- [ ] **Step 6: Run to verify the pass**

Run: `core src/platform tests/routes/inbox.test.ts tests/profile`, then `types`. Expected: PASS; `exit 0`.

- [ ] **Step 7: Commit**

```bash
git add packages/core/src/platform/capabilities.ts packages/core/src/platform/capabilities.test.ts docs/headless-api.md docs/security.md docs/superpowers/plans/2026-12-08-daemon-apns-and-notify.md
git commit -m "docs(api): capabilities apns-v1, notify-v1 and chat-client-id, and the routes for a native app"
```

---

### Task 12: The full suites, a smoke start, and an end-to-end check with `curl`

**Files:** none, unless a check fails. A failure goes back to the task that owns the code: write a test there first, then the fix, then commit.

**Interfaces:**
- Consumes: all the tasks before. `scripts/fake-apns.mjs` prints one JSON line for each request; the daemon reads `DISPATCH_APNS_ORIGIN`.

- [ ] **Step 1: Run the full suites one time**

```bash
(cd $W/packages/core && env -u DISPATCH_API -u DISPATCH_AUTH npx vitest run > "$OUT/core-full.txt" 2>&1; echo "exit $?")
(cd $W/packages/web && npx vitest run > "$OUT/web-full.txt" 2>&1; echo "exit $?")
(cd $W && pnpm lint > "$OUT/lint.txt" 2>&1; echo "exit $?"); types
```

Expected: `exit 0` four times. If a core file fails with `socket hang up` or a 404/401/501 from another server, run that file alone three times before you call it a failure. Do not run the web suite and a web build at the same time.

- [ ] **Step 2: Build in the worktree and start the fake APNs server and an isolated daemon**

```bash
S=$(mktemp -d); mkdir -p $S/home; echo "$S"
(cd $W && pnpm build > $S/build.txt 2>&1; echo "exit $?")                      # exit 0
APNS_PORT=4871; PORT=4872                                                      # change a port if `lsof -nP -iTCP:<port> -sTCP:LISTEN` prints a line
node $W/packages/core/scripts/fake-apns.mjs --port $APNS_PORT > $S/apns.log 2>&1 & echo $! > $S/apns.pid
HOME=$S/home PORT=$PORT DISPATCH_TELEMETRY=0 DISPATCH_APNS_ORIGIN=http://127.0.0.1:$APNS_PORT DISPATCH_WEB_DIST=$W/packages/web/dist \
  node $W/packages/core/dist/server.js > $S/daemon.log 2>&1 & echo $! > $S/daemon.pid
```

Expected (the smoke start): `$S/daemon.log` gets the line `Dispatch server listening on port 4872` and no `ERR_MODULE_NOT_FOUND`. `$S/apns.log` starts with `fake-apns listening on 4871`.

- [ ] **Step 3: Sign in as a device, save a key, register a token**

```bash
B=http://127.0.0.1:$PORT; T=$(cat $S/home/.dispatch/access-token); UA='Dispatch-iOS/1.0 (iPhone)'
c() { curl -s -b $S/jar -A "$UA" -H 'Content-Type: application/json' "$@"; }
curl -s -c $S/jar -A "$UA" -H 'Content-Type: application/json' -d "{\"token\":\"$T\"}" $B/api/access/login            # {"ok":true}
c $B/api/whoami                                                                                                        # {"kind":"owner","deviceId":"<D>"}
openssl ecparam -name prime256v1 -genkey -noout | openssl pkcs8 -topk8 -nocrypt > $S/key.p8
node -e 'const fs=require("fs");process.stdout.write(JSON.stringify({keyId:"ABC1234DEF",teamId:"TEAM123456",bundleId:"com.example.dispatch",key:fs.readFileSync(process.argv[1],"utf8")}))' $S/key.p8 > $S/key.json
c -X PUT --data @$S/key.json $B/api/push/apns     # {"configured":true,"keyId":"ABC1234DEF","teamId":"TEAM123456","bundleId":"com.example.dispatch"}
c $B/api/push/apns                                 # the same body; no "PRIVATE KEY"
stat -f '%Lp' $S/home/.dispatch/apns.json          # 600
TOKEN=$(printf 'a1%.0s' $(seq 32))
c -d "{\"token\":\"$TOKEN\",\"environment\":\"sandbox\"}" $B/api/push/apns/devices                                     # {"ok":true,"deviceId":"<D>"}
curl -s -H "Authorization: Bearer $T" -H 'Content-Type: application/json' -d "{\"token\":\"$TOKEN\",\"environment\":\"sandbox\"}" $B/api/push/apns/devices   # {"error":"device_required"}
c $B/api/push/subscriptions                        # one row: "label":"iPhone app", "host":"api.sandbox.push.apple.com"; the token is not in the answer
c -X POST $B/api/push/apns/test                    # {"sent":1,"failed":[]}
```

Expected in `$S/apns.log`: one line with `"topic":"com.example.dispatch"`, a `path` that ends with the token, and `"dispatch":{"kind":"account"}`.

- [ ] **Step 4: `notify`, its limit, and the Inbox**

```bash
id() { node -pe 'JSON.parse(require("fs").readFileSync(0,"utf8")).id'; }
SID=$(c -d '{"provider":"claude-code","name":"verify","workingDir":"/tmp"}' $B/api/sessions | id)
TID=$(c -d '{"type":"shell","label":"sh"}' $B/api/sessions/$SID/terminals | id)
for n in 1 2 3 4 5 6 7; do c -o /dev/null -w '%{http_code}\n' -d "{\"text\":\"notice $n\"}" $B/api/terminals/$TID/notify; done   # 200 six times, then 429
c -X PUT -d '{"value":{"id":"e2e1","title":"E2E item","kind":"text","text":"body","createdAt":"2026-12-08T00:00:00.000Z","seenAt":null}}' $B/api/plugins/previews/data/preview:e2e1
```

Expected in `$S/apns.log`: six lines with `"kind":"notify"`, the alert title `verify · sh`, `"thread-id":"thread:<TID>"`; then one line with `"kind":"inbox"`, `"dropId":"e2e1"`, the alert `{"title":"Inbox","body":"E2E item"}` and `"badge":1`. (The recipe for a project and a thread is in `.claude/skills/verify/SKILL.md`.)

- [ ] **Step 5: `clientId`, the Chat notification, and presence**

```bash
M='{"text":"hello","project":null,"images":[],"clientId":"e2e-1"}'
c -o /dev/null -w '%{http_code}\n' -d "$M" $B/api/endless/send     # 202
c -d "$M" $B/api/endless/send                                      # {"ok":true,"duplicate":true}
```

Read `c $B/api/endless/state` until `turn.status` is `idle` or `failed` (at most 2 minutes). Then:

```bash
c "$B/api/endless/messages?limit=20" | grep -o '"clientId":"e2e-1"' | wc -l      # 1
grep -c '"kind":"chat"' $S/apns.log                                              # 1
```

Expected: the `chat` line has `"category":"CHAT_REPLY"` and `"thread-id":"chat"`. Its body is the start of the reply, or `Chat stopped with an error` when the `claude` CLI has no sign-in under the fake home. The two results are correct.

```bash
c -d '{"deviceId":"a-mac-browser","foreground":true,"view":"chat"}' $B/api/push/presence
c -o /dev/null -w '%{http_code}\n' -d '{"text":"again","project":null,"images":[],"clientId":"e2e-2"}' $B/api/endless/send   # 202
```

Wait for the end of the turn as before. Send the presence line again each 60 seconds while you wait. Expected: `grep -c '"kind":"chat"' $S/apns.log` is still `1`.

- [ ] **Step 6: A revoke stops the sends; the capabilities; no secret in the log**

```bash
D=$(c $B/api/whoami | node -pe 'JSON.parse(require("fs").readFileSync(0,"utf8")).deviceId')
curl -s -o /dev/null -w '%{http_code}\n' -X DELETE -H "Authorization: Bearer $T" $B/api/access/devices/$D     # 200 or 204
L=$(wc -l < $S/apns.log)
curl -s -X POST -H "Authorization: Bearer $T" $B/api/push/apns/test                                            # {"sent":0,"failed":[]}
test "$(wc -l < $S/apns.log)" = "$L" && echo NO-SEND                                                           # NO-SEND
curl -s -H "Authorization: Bearer $T" $B/api/host-context | grep -oE 'apns-v1|notify-v1|chat-client-id'       # three lines
grep -c "$TOKEN" $S/daemon.log; grep -c 'PRIVATE KEY' $S/daemon.log; grep -cF "$(sed -n 2p $S/key.p8)" $S/daemon.log   # 0, 0, 0
```

- [ ] **Step 7: Stop only the two processes of this task**

```bash
kill $(cat $S/daemon.pid) $(cat $S/apns.pid)
```

- [ ] **Step 8: Commit a fix if a step made one** (`git status` shows nothing when no step failed)

---

## Appendix: Facts for the release note and for docs/ios-app.md

Task 11 checks this list against the code. The release note, the version bump and `docs/ios-app.md` are not part of this plan.

**For the owner (release note and setup guide)**

- Settings > Notifications has an "iPhone app" card. The owner pastes the Key ID, the Team ID, the bundle ID and the text of the `.p8` file. "Send a test" sends one notification to each registered iPhone.
- The key is in `~/.dispatch/apns.json` (mode 0600). No route gives it back. The file browser does not serve it.
- Notifications that are new: Chat replied (or stopped with an error); a thread's `notify`; a new Inbox item. The thread bell, the usage warning, roles, plugins and sharing now also reach the app.
- A reply that the owner reads in Chat on a device rings no device for 90 seconds. A browser counts only while its page is visible and the owner used it in the last 3 minutes. Each browser reports this, also with notifications off.
- A notification now shows text: the first 140 characters of a Chat reply, and a thread's notice. The text passes through Apple's servers (and the browser's push servers). The switch "Show message text in notifications" turns it off; the default is on.
- A thread can use `notify` at most 6 times in an hour. The daemon sets the title (`<project> · <thread label>`; Task 11 check: only the label when the thread's project has no name, and `Thread` when the thread has no label). The notice is also a line in Chat's log, and it starts no Chat turn.
- An iPhone with the installed web page (notifications on) and the app gets each notification two times. Remove the web page's row in Settings > Notifications.
- A revoke of the iPhone in Settings > Devices, and `dispatch access rotate`, stop its notifications. The app shows as "iPhone app" in the device list and in the notification list.
- The paid Apple Developer Program is necessary for the key.

**For the app builder (docs/ios-app.md and the app plan)**

- Capabilities: `apns-v1`, `notify-v1`, `chat-client-id` in `GET /api/host-context`.
- `GET /api/whoami` answers `{kind: 'owner', deviceId}` for a device cookie. No `deviceId` means that the app must pair again.
- `POST /api/push/apns/devices` needs the device cookie. A tailnet or local admission with no cookie, and a bearer token, answer `403 {error: 'device_required'}`. The token is hex, 64 to 200 characters, an even length; the daemon stores it in lower case. (Task 11 check: the code also refuses an odd length.)
- Presence: `POST /api/push/presence {deviceId, foreground, view: 'chat'}` with the `deviceId` of the register answer. An entry is good for 90 seconds, so the app sends it again inside that time.
- A send: `202 {ok: true}` for a new message, `200 {ok: true, duplicate: true}` for the same `clientId` inside 10 minutes (a daemon restart included). A bad `clientId` answers `400`.
- The payload is in the Contract of this plan. A thread bell, a role message and a share request have `terminalId` and `sessionId` (Task 11 check: a role message with no thread, such as "role disabled", has only `sessionId` and the group `account`). A Chat reply and a notice have `i` when Chat logged a row. An Inbox item has `dropId`. `badge` is the Inbox unread total at the time of the send.
- `apns-collapse-id` is set only for a usage warning and for a plugin notification.
- The user agent `Dispatch-iOS/<version> (iPhone)` gives the name "iPhone app".
- Not in this version: a notification for an Inbox item that a voice call made; an "end every device" action (the code has no such action).
