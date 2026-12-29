// packages/core/src/platform/capabilities.ts
// What this build ENFORCES, advertised to OS (heartbeat body, and the hosted bootstrap data) so OS can
// refuse to open an older image for a business person. One list; each value must be true of the
// code that ships it (capabilities.test.ts proves each claim against the tree):
//   base-path       served under DISPATCH_BASE_PATH (daemon/base-path.ts)
//   os-tools-proxy  the loopback company-tools proxy (os/tools-proxy.ts); the box token never reaches a thread.
//                   Since 2026-11-11 each company system is its own MCP server (os/os-servers.ts); the
//                   string stays because OS checks it.
//   profile         the business-profile route gate (profile/business-gate.ts), following the live
//                   profile from OS (os/profile.ts)
//   headless-v1     the API contract of docs/headless-api.md (a view in OS drives this daemon; GET /api/chats)
//   idle-info       the heartbeat reports `automations` and a real `lastActivityAt` (os/idle-info.ts), so OS
//                   may sleep an idle box without stepping on scheduled work
//   gate-v2         the profile gate decides from the MATCHED ROUTE, with default deny: every route and
//                   WebSocket has a row in profile/business-routes.ts, an unclassified one is refused, and a
//                   path has one spelling (http/canonical-path.ts). The file routes serve the person's own
//                   folders only (files/path-policy.ts). OS should require it before it admits a business person.
//   inbox-v1        the Inbox routes for a view outside this web client (routes/inbox.ts, docs/headless-api.md
//                   section 11): the owner lists the drops a thread handed over, reads their files by id, marks
//                   them read and deletes them. A thread's or a plugin's key gets owner_only on them.
//   live-tools-v1   a running thread learns of a changed tool list (os/tools-proxy.ts): each company system's
//                   server declares `tools.listChanged`, the GET event stream of /api/os/mcp/<system> carries
//                   `notifications/tools/list_changed`, a system the person has not connected has its `connect`
//                   tool, and POST /api/os/connections/refresh is the platform's signal.
//   codex-signout-v1 the person signs the box's own Codex login out (DELETE /api/accounts/codex/cli,
//                   auth/codex-signout.ts): 409 while a Codex thread works, else every Codex thread ends,
//                   `codex logout` runs as the agent, and the usage figures of that login are forgotten.
//   subagents-v1    a thread's subagents (structured/shared/subagents.ts): Codex sub-thread frames reach the
//                   thread tagged `parent_tool_use_id`; a `system/subagent` frame for each state change (both
//                   harnesses); a subagent's approvals and questions surface like the main agent's; the thread
//                   stays `working` while one runs; GET …/agents, GET …/agents/:agentId/journal, POST
//                   …/agents/:agentId/stop and …/agents/stop-all (routes/subagents.ts); a finished Codex
//                   subagent's result starts a main turn when the main agent is idle.
//   ask-effort-v1  Validates each v2 thread's effort and forwards the saved value to OS.
//   ask-picker-v1   Explicit pairs from the OS broker for new Ask threads. The relay checks the
//                   thread's own key, model and wire on every call. OpenCode remains developer-only.
//   company-claude-v1 (a fact of THIS MOMENT, like privsep-v1 below; reported by boxCapabilities) a Claude Code thread may run on a company model the platform grants (`modelAccess` /
//                   `modelProxy` of the broker answer, os/company-model.ts): its Messages traffic goes to the
//                   loopback relay POST /api/os-model/anthropic/v1/messages[/count_tokens] (os/model-relay.ts)
//                   with its own per-thread key, and the daemon forwards it with the box token. The person's
//                   own Claude login keeps working for every other thread.
//   host-identity-v1 a new thread may carry `origin: { kind: "host", hostName, assistantName }`
//                   (sessions/thread-origin.ts, docs/headless-api.md section 13): its system prompt
//                   then says it is the host's assistant inside the host's product, and the text the daemon
//                   injects into it names no product of this box. Threads made without it are unchanged.
//   turn-source-v1  (a fact of THIS START: reported only with privsep-v1, because without it a workload can be
//                   the daemon's user and nothing it records is trustworthy) every call the box makes to the platform for a thread (company tools, the export download,
//                   the company-model relay) carries `x-dispatch-turn-source`: who started the turn the thread
//                   runs now, from the daemon's own record (sessions/turn-source.ts, docs/headless-api.md
//                   section 8). `user` only for the owner's own words; a thread key cannot set it.
//   thread-keys-v1  (a fact of THIS START, like privsep-v1) a thread's key counts only from a process of that
//                   thread (privsep/key-binding.ts): a key read out of another thread's environment gets 403
//                   `key_not_bound`. Needs privsep-v1, CAP_SYS_PTRACE in the daemon, the workload
//                   filter (docker/hosted/workload-exec.c: no ptrace, process_vm_*, pidfd_getfd between
//                   workloads) and non-dumpable workloads (docker/hosted/workload-nodump.c: no
//                   /proc/<pid>/mem, environ or fd/ between workloads), proven by the start-up self-check.
//                   A thread whose key cannot be bound (Codex) sends `user-unbound`, never `user`.
//   apns-v1         notifications to the Dispatch iPhone app through APNs (push/apns.ts, routes/push-apns.ts,
//                   docs/headless-api.md section 14): the owner saves the APNs key (GET/PUT/DELETE
//                   /api/push/apns, kept in <dataDir>/apns.json, mode 0600, never answered) and sends a test
//                   (POST /api/push/apns/test); a signed-in device registers its token (POST/DELETE
//                   /api/push/apns/devices, the device cookie only); every sender reaches both Web Push and
//                   APNs (push/service.ts fanOut); a revoke or a rotate removes the token.
//   notify-v1       the `notify` thread tool (overseer/agency-mcp.ts) and POST /api/terminals/:terminalId/notify
//                   (routes/notify.ts, push/thread-notify.ts): one notification with the daemon's title and one
//                   line in Chat's log, 1 to 500 characters, 6 for one thread in a rolling hour.
//   chat-client-id  POST /api/endless/send takes `clientId` (routes/endless.ts): the first user row of that
//                   message keeps it (endless/store.ts, column client_id) in its `endless:message` event and in
//                   GET /api/endless/messages, and a second send with the same id inside 10 minutes starts no
//                   turn and answers 200 {ok: true, duplicate: true}.
//   chat-after-page GET /api/endless/messages takes `after=<i>` (routes/endless.ts, endless/store.ts `after`): the
//                   rows after row i, oldest first, with `hasMoreAfter`: the newer page of a window (`around`).
//   access-prove-v1 POST /api/access/prove (auth/access-gate.ts, docs/headless-api.md section 14): with no credential,
//                   a device id and a nonce, the daemon answers HMAC-SHA256(SHA-256(the device's cookie value),
//                   "dispatch-prove-v1|<nonce>|<deviceId>"), so the iPhone app checks an address before it sends its
//                   cookie over plain http. An id not in the device list gets the same shape with a random key.
//   apns-from-v1    each APNs payload carries `dispatch.from`, the tag of the receiving device's pairing (push/note.ts
//                   pushFromTag: HMAC with the prove route's key, prefix "dispatch-push-v1|"), and its thread-id and
//                   collapse id start with the tag's first 8 characters: an iPhone app paired with several daemons
//                   knows which one sent a notification, and no daemon can pass as another. Left out with apns-v1
//                   while the profile is business.
//   memory-guard-v1 (a fact of THIS MOMENT) the memory guard runs (os/memory-guard-host.ts, on when the host sets
//                   DISPATCH_MEMORY_GUARD=1): a command that fills the box's memory is stopped before the box
//                   stops answering, the agent is told why, and the heartbeat carries `memory`
//                   (`limitMb`, `usedMb`, `peakMb`, `kills`, `lastKillAt`).
// Served by GET /api/host-context (OS reads it at provisioning) and sent on every heartbeat.
import { execNodumpProven, privsepProven } from '../privsep/selfcheck.js';
import { companyClaudePermitted } from '../os/login-policy.js';
import { keyBindingActive } from '../privsep/key-binding.js';
import { currentProfile } from '../os/profile.js';
import { memoryGuardActive } from '../os/memory-guard-host.js';

export const BOX_CAPABILITIES = ['base-path', 'os-tools-proxy', 'profile', 'headless-v1', 'idle-info', 'gate-v2', 'inbox-v1', 'live-tools-v1', 'subagents-v1', 'codex-signout-v1', 'host-identity-v1', 'apns-v1', 'notify-v1', 'chat-client-id', 'chat-after-page', 'access-prove-v1', 'apns-from-v1', 'ask-picker-v1', 'ask-effort-v1'] as const;
export type BoxCapability = (typeof BOX_CAPABILITIES)[number];

/**
 * `privsep-v1`: every workload runs as an unprivileged user that cannot read the daemon's secrets or
 * state, and the owner credential is refused from inside the box (docs/hosted-privilege-separation.md).
 * Unlike the list above it is a fact of THIS START, not of the build: it is reported only when the
 * start-up self-check, run as the agent user, failed every access it should fail.
 */
export const PRIVSEP_CAPABILITY = 'privsep-v1';

/**
 * `company-claude-v1`: a Claude Code thread can run on a company model (os/company-model.ts). Reported
 * only while no managed Claude Code file forces the person's own login (os/login-policy.ts): under
 * `forceLoginMethod` Claude Code refuses the relay's token before any request.
 */
export const COMPANY_CLAUDE_CAPABILITY = 'company-claude-v1';

/**
 * `thread-keys-v1`: thread keys are bound to their thread's processes (privsep/key-binding.ts). A fact of
 * this start: reported only with `privsep-v1` and when the daemon could turn the binding on.
 */
export const THREAD_KEYS_CAPABILITY = 'thread-keys-v1';

/** `turn-source-v1`: the turn source header (sessions/turn-source.ts). Reported only with `privsep-v1`. */
export const TURN_SOURCE_CAPABILITY = 'turn-source-v1';

/** `memory-guard-v1`: the memory guard runs and reads the box's memory (os/memory-guard-host.ts). Reported only then. */
export const MEMORY_GUARD_CAPABILITY = 'memory-guard-v1';

/**
 * `thread-keys-v1` now: privsep proven, the key binding on, and the workload filter, the non-dumpable
 * library and the closed exec window (exec-nodump: the dynamic loader is 0711) proven. Box-wide: a thread whose harness cannot have its key bound (Codex, `keyBound: false`)
 * never sends `user` (it sends `user-unbound`), so the capability does not depend on which harnesses run.
 */
export function threadKeysBound(): boolean {
  return privsepProven() && keyBindingActive() && execNodumpProven();
}

/**
 * What this daemon reports now: the build's list, `company-claude-v1` while the policy permits it, `privsep-v1`
 * when this start proved it, `memory-guard-v1` while the memory guard runs. `apns-v1` is left out while the live profile (os/profile.ts) is business: that
 * profile refuses the six APNs routes (profile/business-routes.ts, D12), so a client must not offer them.
 */
export function boxCapabilities(env: NodeJS.ProcessEnv = process.env): string[] {
  const business = currentProfile() === 'business';
  return [
    ...BOX_CAPABILITIES.filter((c) => !(business && (c === 'apns-v1' || c === 'apns-from-v1'))),
    ...(companyClaudePermitted(env) ? [COMPANY_CLAUDE_CAPABILITY] : []),
    ...(privsepProven() ? [PRIVSEP_CAPABILITY, TURN_SOURCE_CAPABILITY] : []),
    ...(threadKeysBound() ? [THREAD_KEYS_CAPABILITY] : []),
    ...(memoryGuardActive() ? [MEMORY_GUARD_CAPABILITY] : []),
  ];
}
