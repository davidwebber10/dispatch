/**
 * The company's own Google Workspace server: one integration row that stands in front of Google's servers
 * and passes Google's confirmation questions on (trash, a new Gmail filter, a share). Its forms follow the
 * same rules as the Google rows (structured/elicitation.ts).
 *
 * A form carries only its server's name, and anyone can give a server a name. So the name alone is not
 * trusted: the daemon's own shared copy (integrations/shared-proxy.ts askedFrom) must have passed a question
 * on to this process, under that name, from the company's address. A row with that name and another address, and a
 * server with that name that a thread runs by itself, keep the rule for every other server. So does a
 * per-thread copy (DISPATCH_SHARED_INTEGRATIONS=0): its questions do not pass through the daemon.
 *
 * This repository is public, so the name and the address are here only as the SHA-256 of
 * "<name>\n<address>". To make one for a row: googleRowDigest(name, address).
 */
import { createHash } from 'node:crypto';

export const COMPANY_GOOGLE_ROWS: ReadonlySet<string> = new Set([
  'b6520c80aebe1cd221668bb4afe8e28af5f4af450481e2ce5ae0dafcff764da5',
]);

/** The digest of a row's name and address, or null for an address that is no URL. Compared as a parsed URL, so two spellings of one address are the same. */
export function googleRowDigest(name: string, address: string): string | null {
  let href: string;
  try { href = new URL(address).href; } catch { return null; }
  return createHash('sha256').update(`${name}\n${href}`).digest('hex');
}

/** A check for setGoogleRowCheck(). `askedFrom`: the address a question under that name came from, to that thread's process, or null. */
export function googleRowCheck(askedFrom: (name: string, thread?: string) => string | null, trusted: ReadonlySet<string> = COMPANY_GOOGLE_ROWS): (name: string, thread?: string) => boolean {
  return (name, thread) => {
    const address = askedFrom(name, thread);
    const digest = address ? googleRowDigest(name, address) : null;
    return !!digest && trusted.has(digest);
  };
}
