import type { TailscaleAccess } from './tailscale-access.js';

/**
 * The owner's switch for the credential-free Tailscale path (Settings > Devices & access > Tailscale).
 *
 * - `off` (the start value on every install, and the value when nothing is saved): no request gets in for being
 *   on the tailnet. Every device signs in with a code or the token.
 * - `serve`: a request that `tailscale serve` relays over https with the owner's identity headers gets in
 *   (access-gate.ts `isKnownLocalHost`, the Tailscale-User-Login rule).
 * - `direct`: `serve`, plus a request to this machine's tailnet address from an untagged device of the owner's
 *   Tailscale user (access-gate.ts `decide`, the direct rule). Plain http: a page on a network that the owner
 *   does not trust can act as the owner (docs/network-access.md).
 *
 * Address discovery (`/api/state/tailscale`, `/api/access/addresses`, the setup wizard) does not depend on it.
 */
export type TailscaleMode = 'off' | 'serve' | 'direct';

export const TAILSCALE_MODES: readonly TailscaleMode[] = ['off', 'serve', 'direct'];

/** Narrow to wide. A caller that may not widen may only pick a value of the same or a lower rank. */
export const TAILSCALE_MODE_RANK: Readonly<Record<TailscaleMode, number>> = { off: 0, serve: 1, direct: 2 };

export function parseTailscaleMode(v: unknown): TailscaleMode | null {
  return typeof v === 'string' && (TAILSCALE_MODES as readonly string[]).includes(v) ? (v as TailscaleMode) : null;
}

const NOBODY: TailscaleAccess = { self: async () => null, isOwnerPeer: async () => false };

/**
 * THE one place where the switch is enforced: the readers that the access gate gets. `serve` is the reader of the
 * serve rule, `direct` the reader of the direct rule. Each call reads the mode first, so a change counts at the next
 * request, and no cache of the real reader (60 s for `self`, 5 min for an allowed peer) can outlive it.
 * The real reader stays as it is for address discovery.
 */
export function gatedTailscale(real: TailscaleAccess, mode: () => TailscaleMode): { serve: TailscaleAccess; direct: TailscaleAccess } {
  const gate = (allowed: (m: TailscaleMode) => boolean): TailscaleAccess => ({
    self: () => (allowed(mode()) ? real.self() : NOBODY.self()),
    isOwnerPeer: (addr) => (allowed(mode()) ? real.isOwnerPeer(addr) : NOBODY.isOwnerPeer(addr)),
    // The serve rule matches the Host against the serve config (security review 3, B1).
    serveStatus: () => (allowed(mode()) && real.serveStatus ? real.serveStatus() : Promise.resolve(null)),
  });
  return { serve: gate((m) => m !== 'off'), direct: gate((m) => m === 'direct') };
}

/** Who changed the switch, for the log line (security review 2, finding 8). No address, no secret. */
export type TailscaleModeCaller = 'credential' | 'local' | 'local proxy' | 'tailscale serve path' | 'tailscale direct path' | 'allowed host';

export interface TailscaleFacts {
  /** This machine's Tailscale as the REAL reader sees it, whatever the switch says. */
  running: boolean;
  /** tailscaled uses userspace networking (`TUN: false`): a tailnet peer reaches Dispatch over loopback. */
  userspace: boolean;
  /** Allowed hosts (`dispatch access allow-host`) that are this machine's tailnet names: they let in every switch position. */
  allowedTailnetHosts: string[];
}

export interface TailscaleModeService {
  get(): TailscaleMode;
  /**
   * Save a value. `mayWiden` false: a wider value than the saved one throws `WidenRefused`. Each call tells the
   * listeners, also for the same value: a hand edit of access.json may have narrowed it with sockets still open.
   */
  set(mode: TailscaleMode, opts: { mayWiden: boolean; by?: TailscaleModeCaller }): TailscaleMode;
  /** Called after each `set` (the sockets close what the value no longer admits). */
  onChange(cb: (mode: TailscaleMode) => void): () => void;
  /** For Settings: what the real reader sees, whatever the switch says. */
  facts(): Promise<TailscaleFacts>;
}

export class WidenRefused extends Error {}

/** The daemon's start-up lines about the network (server.ts). */
export function networkStartLines(mode: TailscaleMode): string {
  const ts = mode === 'off' ? 'off' : mode === 'serve' ? 'on, https only' : 'on, all Tailscale addresses';
  return `Network: other devices need the access token or a sign-in code (run "dispatch access").\nTailscale devices without sign-in: ${ts} (Settings > Devices & access > Tailscale).`;
}
