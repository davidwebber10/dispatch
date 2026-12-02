import type { Budget } from './budget';
import type { ShareRoom } from './room';

export interface Env {
  ROOM: DurableObjectNamespace<ShareRoom>;
  ASSETS: Fetcher;
  /** wrangler secret put OWNER_SECRET — the owner's Dispatch daemon sends it as a Bearer token. */
  OWNER_SECRET: string;
  /** Cloudflare rate limiters, keyed by client IP (absent in tests: then only the room's own limits apply). */
  JOIN_LIMIT?: RateLimit;
  API_LIMIT?: RateLimit;
  /** Set by the deploy command from services/lookwith/package.json. */
  VERSION?: string;

  // ---- the hosted relay (lookwith.me for everybody); none of these is set on a self-hosted relay ----
  /** "1": installs, the budget meter and quotas. The relay refuses to start with HOSTED and OWNER_SECRET. */
  HOSTED?: string;
  /** wrangler secret put RELAY_KEY (32+ characters): signs install tokens, share ids and IP tags. */
  RELAY_KEY?: string;
  /** wrangler secret put OPERATOR_SECRET (32+ characters): the operator stop and ban (scripts/operator.mjs). */
  OPERATOR_SECRET?: string;
  /** The singleton budget meter. */
  BUDGET?: DurableObjectNamespace<Budget>;
  /** Registration burst limit per IP key (the Budget keeps the per-day count). */
  REGISTER_LIMIT?: RateLimit;
  /** Proof-of-work bits for a registration (default 20). */
  POW_BITS?: string;
  /** Prices, the day budget and the quotas: see budget.ts pricesFrom() and quotasFrom(). */
  DAILY_BUDGET_USD?: string;
  NEW_POOL_USD?: string;
  PRICE_REQUEST_PER_MILLION?: string;
  PRICE_WS_MESSAGE_PER_MILLION?: string;
  PRICE_GB_SECOND_PER_MILLION?: string;
  PRICE_WRITE_PER_MILLION?: string;
  DO_MEMORY_GB?: string;
  HEALTH_CACHE_MS?: string;
  REGISTRATIONS_PER_NET_PER_DAY?: string;
  REGISTRATIONS_PER_ASN_PER_DAY?: string;
  REGISTRATIONS_PER_POW_BIT?: string;
  INSTALL_CREATES_PER_DAY?: string;
  INSTALL_SHARE_OF_DAY?: string;
  INSTALL_SHARE_OF_POOL?: string;
  INSTALL_HOST_BYTES_PER_DAY?: string;
  REGISTRATIONS_PER_DAY?: string;
  REGISTRATIONS_PER_IP_PER_DAY?: string;
  /** A room writes its counts every N messages and reports them every M (defaults 50 and 1000). */
  METER_PERSIST_EVERY?: string;
  METER_FLUSH_EVERY?: string;
}
