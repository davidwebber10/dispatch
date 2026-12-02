import { KEY_FRAGMENT, isShareKey, normalizePin } from './protocol';

// The share's end-to-end key (protocol 2, e2e.ts): it comes in the link's fragment (`/<id>#k=<key>`), which a
// browser never sends to a server. share-public/pin-boot.js strips it from the address bar before this bundle
// loads; takeLinkKey strips it again in case that script did not run.
//
// The page keeps the key and the PIN in sessionStorage, per share, for a reload of this tab (the address bar no
// longer has them). Both open the thread: they never go into a request. A new tab asks for the PIN again; a tab
// with no key shows "This link is missing its key". Limit (docs/sharing.md): a script on this origin could read
// them; the page's CSP allows only its own scripts.

/** Where pin-boot.js leaves the link's key for the app. */
export const LINK_KEY_GLOBAL = '__lookwithLinkKey';
const PREFIX = `${KEY_FRAGMENT}=`;

function stripFromLocation(): string | null {
  const hash = location.hash.startsWith('#') ? location.hash.slice(1) : location.hash;
  const parts = hash.split('&');
  const part = parts.find((p) => p.startsWith(PREFIX));
  if (part === undefined) return null;
  const rest = parts.filter((p) => p && !p.startsWith(PREFIX));
  try {
    const url = new URL(location.href);
    url.hash = rest.length ? `#${rest.join('&')}` : '';
    history.replaceState(history.state, '', url.href);
  } catch { /* the key stays in the address bar; the page still works */ }
  return part.slice(PREFIX.length);
}

/** The key the link carries (`#k=`), or null (none, or not a key). It is taken once. */
export function takeLinkKey(): string | null {
  const w = window as unknown as Record<string, unknown>;
  const fromBoot = typeof w[LINK_KEY_GLOBAL] === 'string' ? (w[LINK_KEY_GLOBAL] as string) : null;
  delete w[LINK_KEY_GLOBAL];
  const fromHash = stripFromLocation();
  const raw = fromBoot ?? fromHash;
  return isShareKey(raw) ? raw : null;
}

const keyName = (id: string) => `lookwith:key:${id}`;
const pinName = (id: string) => `lookwith:pin:${id}`;

function read(name: string): string | null {
  try { return sessionStorage.getItem(name); } catch { return null; }
}
function write(name: string, v: string): void {
  try { sessionStorage.setItem(name, v); } catch { /* private mode: this tab only, in memory */ }
}

/** The share's key for this tab: the link's (kept for a reload), else the one this tab kept. */
export function shareKey(id: string, fromLink: string | null): string | null {
  if (fromLink) { write(keyName(id), fromLink); return fromLink; }
  const kept = read(keyName(id));
  return isShareKey(kept) ? kept : null;
}

/** The PIN this tab joined with (it opens the thread with the key), or null. */
export function keptPin(id: string): string | null {
  const p = normalizePin(read(pinName(id)) ?? '');
  return p || null;
}
export function keepPin(id: string, pin: string): void { write(pinName(id), normalizePin(pin)); }

/**
 * The share ended (or the room says it does not exist): this tab forgets its key and PIN (Fable L7). A copy the
 * browser already wrote to disk, or one an extension read, is out of reach; the key opens nothing new once the
 * daemon has dropped it, but it still opens what the relay stored before (no forward secrecy, docs/sharing.md).
 */
export function forgetShare(id: string): void {
  try { sessionStorage.removeItem(keyName(id)); sessionStorage.removeItem(pinName(id)); } catch { /* no storage */ }
}
