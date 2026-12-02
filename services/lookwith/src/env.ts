export interface Env {
  ROOM: DurableObjectNamespace;
  ASSETS: Fetcher;
  /** wrangler secret put OWNER_SECRET — the owner's Dispatch daemon sends it as a Bearer token. */
  OWNER_SECRET: string;
  /** Set by the deploy command from services/lookwith/package.json. */
  VERSION?: string;
}
