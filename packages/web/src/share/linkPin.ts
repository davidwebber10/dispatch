import { normalizePin } from './protocol';

/** Where share-public/pin-boot.js (the first script in <head>) leaves the link's PIN for the app. */
export const LINK_PIN_GLOBAL = '__lookwithLinkPin';

/** Removes the `pin=` part of the fragment from the address bar; returns its raw value, or null when there is none. */
function stripFromLocation(): string | null {
  const hash = location.hash.startsWith('#') ? location.hash.slice(1) : location.hash;
  const parts = hash.split('&');
  const pinPart = parts.find((p) => p.startsWith('pin='));
  if (pinPart === undefined) return null;
  const rest = parts.filter((p) => p && !p.startsWith('pin='));
  try {
    // new URL keeps a `//<id>` path on this origin (a bare path string would read as another host).
    const url = new URL(location.href);
    url.hash = rest.length ? `#${rest.join('&')}` : '';
    history.replaceState(history.state, '', url.href);
  } catch { /* the PIN stays in the address bar; the join still works */ }
  return pinPart.slice(4);
}

/**
 * The PIN a share link carries in its fragment (`/<id>#pin=K7Q2M4XP`, owner request 2026-12-02), or
 * null. It is taken once: a second call gives null. share-public/pin-boot.js strips it from the address
 * bar before this bundle loads; this strips it again in case that script did not run. Other fragment
 * parts (the hosted relay key `k=`) stay.
 *
 * Limits (docs/sharing.md): replaceState changes the current entry only. It does not erase an entry the
 * browser already wrote to its global history or synced to other devices, and a link wrapper (mail
 * scanners, SafeLinks) can see the fragment. End link is the only revoke.
 */
export function takeLinkPin(): string | null {
  const w = window as unknown as Record<string, unknown>;
  const fromBoot = typeof w[LINK_PIN_GLOBAL] === 'string' ? (w[LINK_PIN_GLOBAL] as string) : null;
  delete w[LINK_PIN_GLOBAL];
  const fromHash = stripFromLocation();
  let raw = fromBoot ?? fromHash;
  if (raw === null) return null;
  try { raw = decodeURIComponent(raw); } catch { /* keep it as it is */ }
  return normalizePin(raw) || null;
}
