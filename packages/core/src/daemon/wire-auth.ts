import type express from 'express';
import type Database from 'better-sqlite3';
import { createBoxGate } from '../auth/box-token.js';
import { createAccessGate, type AccessGate, type GateDeps } from '../auth/access-gate.js';
import { createTokenSource } from '../auth/access-token.js';
import { pushFromTag } from '../push/note.js';
import { KeyRegistry } from '../auth/principals.js';
import { createKeyScope } from '../auth/key-scope.js';
import { createPrincipalMiddleware, createLoginKeyCheck } from '../auth/request-principal.js';
import { createNoCredentialStats, type NoCredentialStats } from '../auth/no-credential-stats.js';
import { createPairCodes, type PairCodes } from '../auth/pair-code.js';
import { createDeviceStore, type DeviceStore } from '../auth/devices.js';
import { reachableAddresses, type Reachable } from '../auth/reachable-addresses.js';
import { createAccessConfig } from '../auth/known-hosts.js';
import { createTailscaleAccess, type TailscaleAccess } from '../auth/tailscale-access.js';
import { serveOriginsFor, tcpForwardsTo } from '../auth/tailscale-serve.js';
import { gatedTailscale, TAILSCALE_MODE_RANK, WidenRefused, type TailscaleMode, type TailscaleModeService } from '../auth/tailscale-mode.js';
export { WidenRefused, type TailscaleModeService } from '../auth/tailscale-mode.js';
import { platform } from '../platform/index.js';
import { policyRouter, publicRoute } from '../auth/route-policy.js';
import { mountRouter } from '../http/route-registry.js';
import { privsep } from '../privsep/config.js';
import { isLocalPeer } from '../privsep/local-peer.js';
import { workloadFilterProven } from '../privsep/selfcheck.js';
import { createKeyBinding, type KeyBindingCheck } from '../privsep/key-binding.js';
import { procCanReadWorkloadFds } from '../privsep/peer-process.js';
import * as terminalsDb from '../db/terminals.js';

export interface AuthInputs {
  db: Database.Database;
  dataDir: string;
  /** `open`: every caller is the owner unless it sends a key (tests). `gate`: the request gate of the daemon. */
  mode: 'open' | 'gate';
  basePath: string;
  /** The shared secret of a hosted box (DISPATCH_BOX_TOKEN). With it, the box gate replaces the access gate. */
  boxToken: string | undefined;
  /**
   * The live profile (os/profile.ts). On a hosted box under the BUSINESS profile the owner access token
   * (`~/.dispatch/access-token`, a file every program of the box's user can read) admits nobody: a
   * business person's requests come through the platform's router with the box token, and an agent
   * that reads the file must not become the owner with it. Absent: developer.
   */
  profile?: () => 'business' | 'developer';
  /** False: the gate never asks the tailscale CLI, and the address list is not offered. */
  network: boolean;
  keys?: KeyRegistry;
  clock?: () => number;
  cfAccess?: GateDeps['cfAccess'];
  tailscale?: TailscaleAccess;
  /** Tests: force the thread-key binding on or off on a separated box (default: measured, procCanReadWorkloadFds). */
  keyBinding?: boolean;
  /** Tests: the procfs reads of the binding. */
  keyBindingProc?: import('../privsep/peer-process.js').ProcReader;
}

export interface AuthServices {
  keys: KeyRegistry;
  noCredentialStats: NoCredentialStats;
  /** The request gate. Absent with `open` and on a hosted box. */
  accessGate?: AccessGate;
  /** One-time sign-in codes. Absent with `open`. */
  pairCodes?: PairCodes;
  /** Signed-in devices. Present only with the access gate. */
  devices?: DeviceStore;
  /** apns-from-v1: the tag of a device's pairing in its APNs payloads (`push/note.ts`). */
  pushFromTag?: (deviceId: string) => string | undefined;
  boxToken: string | undefined;
  /** Set with privilege separation: the owner credential counts only from a peer this accepts. */
  ownerPeerOk?: (remoteAddress: string | undefined) => boolean;
  /** Addresses a phone could use to reach this computer. Absent with `open` or without the network. */
  /** `port`: the port this daemon listens on (the request's local port), to find the `tailscale serve` origins that lead here. */
  reachableAddresses?: (port?: number) => Promise<Reachable>;
  /** The owner's switch for the credential-free Tailscale path (auth/tailscale-mode.ts). Present with the access gate. */
  tailscaleMode?: TailscaleModeService;
  /**
   * Add the auth middleware to the app, in the one order that is correct: the box gate, the sign-in
   * route, the access gate, then the principal check. Call it after the security headers and the
   * base-path strip, and before the body parser.
   */
  install(app: express.Express): void;
}


/** A tailscale stand-in for a build with no network: it knows no device. */
const NO_TAILSCALE: TailscaleAccess = { self: async () => null, isOwnerPeer: async () => false };

export function wireAuth(i: AuthInputs): AuthServices {
  const keys = i.keys ?? new KeyRegistry();
  const noCredentialStats = createNoCredentialStats({});
  if (i.mode === 'open') {
    return {
      keys, noCredentialStats, boxToken: undefined,
      install(app) { app.use(createPrincipalMiddleware({ registry: keys, scope: createKeyScope(i.db), via: 'test' })); },
    };
  }
  // The owner token file exists in both modes (a box admits the token as well as the box header).
  const boxToken = i.boxToken;
  // Privilege separation on a hosted box (docs/hosted-privilege-separation.md, section 6): the owner
  // credential is taken only from a peer outside the box, and the owner token file of a local install
  // is neither written nor accepted. A workload has no way to learn or to present owner authority.
  const separated = !!boxToken && privsep() !== null;
  const ownerPeerOk = separated ? (addr: string | undefined) => !isLocalPeer(addr) : undefined;
  const getAccessToken: () => string | null = separated ? () => null : createTokenSource(i.dataDir);
  // Thread-key binding (privsep/key-binding.ts): on a separated box a thread's key counts only from a
  // process of that thread, so a key read out of another thread's environment is useless. It needs
  // CAP_SYS_PTRACE in the daemon (the task definition adds it); without it the binding is off and the
  // box does not report `thread-keys-v1`.
  let keyBinding: KeyBindingCheck | undefined;
  if (separated) {
    if (i.keyBinding !== undefined ? i.keyBinding : procCanReadWorkloadFds()) {
      keyBinding = createKeyBinding({
        rootPid: (id) => terminalsDb.getById(i.db, id)?.pid ?? null,
        // Once this start proved workloads non-dumpable, a key from a dumpable process is refused.
        nonDumpableOnly: () => workloadFilterProven(),
        ...(i.keyBindingProc ? { proc: i.keyBindingProc } : {}),
      });
    } else {
      console.warn('[privsep] the daemon has no CAP_SYS_PTRACE: thread keys are NOT bound to their thread, and "thread-keys-v1" is not reported');
    }
  }
  // What admits a caller as the owner besides the box header: the access token, except for a business
  // person on a hosted box (see `profile` above).
  const ownerToken = (): string | null => (boxToken && i.profile?.() === 'business' ? null : getAccessToken());
  // The request gate (network exposure spec, section 7). On a hosted box the box token is
  // the credential and the router is the only caller, so the gate stays out of the way there.
  // One-time sign-in codes (Settings → Devices & access) that stand in for the token on the login route.
  const pairCodes = createPairCodes();
  // Signed-in devices: one row per browser or phone that signed in. Not on a hosted box, where
  // the router holds the box token and there is no sign-in page.
  const devices = boxToken ? undefined : createDeviceStore(i.db, { getToken: getAccessToken as () => string });
  // The REAL reader: address discovery (Settings, the setup wizard) reads it in every position of the switch.
  const tailscaleAccess = i.tailscale ?? (i.network ? createTailscaleAccess() : NO_TAILSCALE);
  const accessConfig = createAccessConfig(i.dataDir);
  // The gate gets only the readers that the owner's switch gates (auth/tailscale-mode.ts): the one place it is enforced.
  const modeListeners = new Set<(m: TailscaleMode) => void>();
  const notify = (m: TailscaleMode) => { for (const cb of modeListeners) { try { cb(m); } catch { /* a listener never stops the change */ } } };
  // The mode reader remembers the value it last saw (security review 3, C1). A hand edit of access.json is noticed
  // at the next request, which tells the sockets: the open path sockets close then, with no timer.
  let lastMode = accessConfig.tailscaleMode();
  const readMode = (): TailscaleMode => {
    const m = accessConfig.tailscaleMode();
    if (m !== lastMode) {
      console.log(`[access] Tailscale switch: ${lastMode} -> ${m} (by an edit of access.json)`);
      lastMode = m;
      notify(m);
    }
    return m;
  };
  const gated = gatedTailscale(tailscaleAccess, readMode);
  const tailscaleMode: TailscaleModeService = {
    get: readMode,
    set(mode, opts) {
      const cur = readMode();
      if (!opts.mayWiden && TAILSCALE_MODE_RANK[mode] > TAILSCALE_MODE_RANK[cur]) throw new WidenRefused('widen_refused');
      if (mode !== cur) {
        accessConfig.setTailscaleMode(mode);
        // One line per change (security review 2, finding 8): the values and the kind of caller, nothing else.
        console.log(`[access] Tailscale switch: ${cur} -> ${mode} (by ${opts.by ?? 'unknown'})`);
        lastMode = mode;
      }
      notify(mode);
      return mode;
    },
    onChange(cb) { modeListeners.add(cb); return () => { modeListeners.delete(cb); }; },
    facts: async () => {
      const me = await tailscaleAccess.self().catch(() => null);
      const names = new Set(me?.names ?? []);
      return {
        running: me !== null,
        userspace: me?.userspace === true,
        // With the Cloudflare Access check on, an allowed host needs Cloudflare's signed assertion, which serve never sends.
        allowedTailnetHosts: me && !accessConfig.cloudflareAccess() ? accessConfig.allowedHosts().filter((h) => names.has(h.toLowerCase())) : [],
      };
    },
  };
  const accessGate = boxToken
    ? undefined
    : createAccessGate({
        getToken: getAccessToken as () => string,
        isGatewayPeer: (a) => platform.isHostGatewayPeer(a),
        beforeDecide: () => { readMode(); },
        config: accessConfig,
        tailscale: gated.serve,
        tailscaleDirect: gated.direct,
        basePath: i.basePath,
        pairCodes,
        devices,
        ...(i.clock ? { now: i.clock } : {}),
        ...(i.cfAccess ? { cfAccess: i.cfAccess } : {}),
      });
  return {
    keys, noCredentialStats, accessGate, pairCodes, devices, boxToken, ownerPeerOk,
    ...(accessGate ? { tailscaleMode } : {}),
    // apns-from-v1: the tag of a device's pairing in its APNs payloads (push/note.ts). No token: no tag.
    pushFromTag: devices
      ? (deviceId: string) => { const t = getAccessToken(); return t ? pushFromTag(t, deviceId) : undefined; }
      : undefined,
    reachableAddresses: i.network
      ? async (port?: number) => {
          const [me, serve] = await Promise.all([
            tailscaleAccess.self().catch(() => null),
            port && tailscaleAccess.serveStatus ? tailscaleAccess.serveStatus().catch(() => null) : Promise.resolve(null),
          ]);
          return reachableAddresses(
            me?.ips ?? [], platform.flavor === 'wsl',
            port && me ? serveOriginsFor(serve, port, me.names) : [],
            port ? tcpForwardsTo(serve, port) : [],
          );
        }
      : undefined,
    install(app) {
      if (boxToken) app.use(createBoxGate({ boxToken, registry: keys, getToken: ownerToken, ownerPeerOk }));
      if (accessGate) {
        // Before the gate, which has no login exemption. A key never signs in (spec 6.4).
        // Through a policyRouter like every route (the profile guard first; `publicRoute`: anyone may try to sign in).
        const login = policyRouter();
        login.post('/api/access/login', publicRoute, createLoginKeyCheck({ registry: keys }), ...accessGate.loginRoute);
        // The address check of the iPhone app (security review S1): no credential, and a key is not looked at,
        // so a thread, Chat or a plugin gets exactly what a caller with nothing gets.
        login.post('/api/access/prove', publicRoute, ...accessGate.proveRoute);
        mountRouter(app, '', login);
        app.use(accessGate.middleware);
      }
      app.use(createPrincipalMiddleware({
        registry: keys, scope: createKeyScope(i.db), getToken: ownerToken, boxToken, ownerPeerOk, stats: noCredentialStats, devices, keyBinding,
      }));
    },
  };
}
