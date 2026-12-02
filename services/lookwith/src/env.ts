export interface Env {
  ROOM: DurableObjectNamespace;
  ASSETS: Fetcher;
  /** wrangler secret put OWNER_SECRET — the owner's Dispatch daemon sends it as a Bearer token. */
  OWNER_SECRET: string;
  /** Cloudflare rate limiters, keyed by client IP (absent in tests: then only the room's own limits apply). */
  JOIN_LIMIT?: RateLimit;
  API_LIMIT?: RateLimit;
  /** Set by the deploy command from services/lookwith/package.json. */
  VERSION?: string;
}
