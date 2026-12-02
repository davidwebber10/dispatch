import { normalizePin } from './protocol';

/**
 * The PIN a share link carries in its fragment (`/<id>#pin=K7Q2M4XP`, owner request 2026-12-02), or null.
 * A browser never sends the fragment to a server. This removes the `pin=` part from the address bar at
 * once (replaceState: no history entry), so it does not stay on screen, in history or in a screenshot.
 * Call it before any request. Other fragment parts (the hosted relay key `k=`) stay as they are.
 */
export function takeLinkPin(loc: Location = location, hist: History = history): string | null {
  const hash = loc.hash.startsWith('#') ? loc.hash.slice(1) : loc.hash;
  const parts = hash.split('&');
  const pinPart = parts.find((p) => p.startsWith('pin='));
  if (pinPart === undefined) return null;
  const rest = parts.filter((p) => p && !p.startsWith('pin='));
  hist.replaceState(hist.state, '', `${loc.pathname}${loc.search}${rest.length ? `#${rest.join('&')}` : ''}`);
  let raw = pinPart.slice(4);
  try { raw = decodeURIComponent(raw); } catch { /* keep it as it is */ }
  const pin = normalizePin(raw);
  return pin || null;
}
