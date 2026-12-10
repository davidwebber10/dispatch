import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api, ApiError } from '../../api/client';
import { BASE } from '../../lib/basePath';
import { useIsMobile } from '../../hooks/useIsMobile';
import { DevicesList } from './DevicesList';
import { TailscaleAccessGroup, type AddressLookup } from './TailscaleAccessGroup';
import type { TailscaleMode } from '../../api/client';
import { SettingsPage, SettingsGroup, SettingsRow, SettingsDisclosure, fieldFor, codeChip } from './ui';
import { useSubPage } from './subPageNav';
import { Button } from '../ui';
import { fontVar } from '../../lib/fontSize';

/**
 * Settings → Devices & access: sign in another device (network exposure spec, 8.1, first slice).
 *
 * Other devices see Dispatch's sign-in page until they prove they know the access token. The
 * token lives on this computer and `dispatch access` prints it, but a phone cannot type 43
 * random characters. This section asks the daemon for a one-time code (5 minutes, one use)
 * and shows it two ways: as text to type on the sign-in page, and as a QR code of
 * `ADDRESS/#code=XXXX-XXXX`, which the phone's camera opens and which signs the phone in.
 *
 * The address in the QR code is the one the PHONE will use (a tunnel hostname, a Tailscale
 * name), which is often not the address this browser is on, so it is an editable field,
 * remembered per browser. The token itself is never read over the API.
 *
 * 2026-11-07 (docs/design/settings-layout.md): a "Sign in a phone" group (the address as an input
 * row, then the code row), the "Signed-in devices" group (DevicesList: list rows, each device's
 * page holds Rename and Revoke), and the token's details closed in a disclosure.
 */
export const PAIR_ADDRESS_KEY = 'dispatch:pairAddress';

/**
 * localhost, any 127.x.y.z address, ::1, the unspecified address, or an IPv4-mapped form of those
 * (a browser's URL parser rewrites `[::ffff:127.0.0.1]` to `[::ffff:7f00:1]`). On a phone all of
 * these mean the phone itself.
 */
export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (h === 'localhost' || h === '::1' || h === '::' || h === '0.0.0.0') return true;
  const mapped = /^::ffff:(.+)$/.exec(h);
  if (mapped) {
    const hex = /^([0-9a-f]{1,4}):[0-9a-f]{1,4}$/.exec(mapped[1]);
    return hex ? parseInt(hex[1], 16) >> 8 === 127 : isLoopbackHost(mapped[1]);
  }
  return /^127(\.\d{1,3}){3}$/.test(h);
}

function hostOfAddress(address: string): string | null {
  try { return new URL(address.includes('://') ? address : `http://${address}`).hostname; } catch { return null; }
}
export const isLoopbackAddress = (address: string): boolean => {
  const h = hostOfAddress(address);
  return h !== null && isLoopbackHost(h);
};

/** The page's own scheme, port and base path, with the host swapped for one the phone can reach. */
export function phoneAddress(loc: { protocol: string; port: string }, host: string, base: string): string {
  return `${loc.protocol}//${host}${loc.port ? `:${loc.port}` : ''}${base}`;
}

function pageIsLoopback(): boolean {
  try { return isLoopbackHost(location.hostname); } catch { return false; }
}

function defaultAddress(): string {
  try {
    // A saved loopback address is useless on a phone, so it counts as unset.
    const saved = localStorage.getItem(PAIR_ADDRESS_KEY);
    if (saved && !isLoopbackAddress(saved)) return saved;
  } catch { /* ignore */ }
  try { return `${location.origin}${BASE}`; } catch { return ''; }
}

/** True when the user already chose an address (a saved one that a phone can use). */
function hasChosenAddress(): boolean {
  try {
    const saved = localStorage.getItem(PAIR_ADDRESS_KEY);
    return !!saved && !isLoopbackAddress(saved);
  } catch { return false; }
}

/** True for an address that a phone would open over plain http (its browser then gives no microphone). */
export function isPlainHttpAddress(address: string): boolean {
  return /^http:\/\//i.test(address.trim());
}

/** Line breaks, tabs, the Unicode line and paragraph separators, and bidi controls: never part of an address. */
const ADDRESS_JUNK = /[\r\n\t\u2028\u2029\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]+/g;
export function cleanAddress(v: string): string {
  return v.replace(ADDRESS_JUNK, '');
}

/**
 * An address a QR code can carry (security review 4, E-1 and E-3): http or https, a host, no user name or password, and
 * text that every URL parser reads the same way. The typed text must start with `<scheme>//<host[:port]>` exactly as
 * the browser's parser writes it (scheme and host compared without case), followed by `/` or the end. So `\`, `@`,
 * `?` and `#` are refused (the iPhone's parser can read another host from them), and so is a host that the parser
 * changed (punycode of a look-alike, a fraction slash, a short IPv4 form).
 */
export function isUsableAddress(address: string): boolean {
  const typed = cleanAddress(address).trim();
  if (/[\\@?#]/.test(typed)) return false;
  let u: URL;
  try { u = new URL(typed); } catch { return false; }
  if ((u.protocol !== 'http:' && u.protocol !== 'https:') || !u.hostname || u.username || u.password) return false;
  const head = `${u.protocol}//${u.host}`;
  if (typed.slice(0, head.length).toLowerCase() !== head.toLowerCase()) return false;
  let rest = typed.slice(head.length);
  // The parser leaves out a default port (`:443` for https, `:80` for http); typed, it is still the same address.
  const def = u.protocol === 'https:' ? ':443' : ':80';
  if (!u.port && rest.startsWith(def)) rest = rest.slice(def.length);
  return rest === '' || rest.startsWith('/');
}

/** The link the QR code carries: the address plus the code in the fragment, which browsers never send to a server. */
export function pairLink(address: string, code: string): string {
  return `${address.trim().replace(/\/+$/, '')}/#code=${encodeURIComponent(code)}`;
}

/**
 * The address field: one line of text that wraps, so a long https address is read in full before a code goes to it
 * (review 2, design 2). It grows with its text, and Enter types no new line. The phone size keeps the 16 px text
 * that stops iOS Safari from zooming on focus.
 */
function AddressField({ value, onChange, phone, pending }: { value: string; onChange: (v: string) => void; phone: boolean; pending: boolean }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const fit = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight + 2}px`; // + the 1 px borders (border-box)
  }, []);
  useLayoutEffect(fit, [value, phone, fit]);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    let width = el.clientWidth;
    // A new width wraps the text again; a new height (set by fit) is ignored, so there is no loop.
    const ro = new ResizeObserver(() => { if (el.clientWidth !== width) { width = el.clientWidth; fit(); } });
    ro.observe(el);
    return () => ro.disconnect();
  }, [fit]);
  return (
    <textarea
      ref={ref}
      rows={1}
      aria-label="Address the phone will use"
      aria-busy={pending || undefined}
      value={value}
      onChange={(e) => onChange(cleanAddress(e.target.value))}
      onKeyDown={(e) => { if (e.key === 'Enter') e.preventDefault(); }}
      spellCheck={false}
      autoCapitalize="off"
      autoCorrect="off"
      placeholder={pending ? 'Finding an address…' : 'https://dispatch.example.com'}
      style={{
        ...fieldFor(phone), width: '100%', display: 'block', height: phone ? 36 : 30, minHeight: phone ? 36 : 30,
        padding: phone ? '7px 9px' : '5px 9px', lineHeight: phone ? '20px' : '18px', fontFamily: 'var(--font-mono)',
        resize: 'none', overflow: 'hidden', overflowWrap: 'anywhere', whiteSpace: 'pre-wrap',
      }}
    />
  );
}

export function AccessSection() {
  // This page is open on localhost, which a phone cannot use. Ask the daemon for an address it can,
  // unless the user already chose one. 'auto' = filled in for them; 'none' = nothing found.
  const loopbackPage = useState(pageIsLoopback)[0];
  // While that lookup runs, the field shows nothing (not the page's own localhost address): review 2, design 3.
  const [address, setAddress] = useState(() => (loopbackPage && !hasChosenAddress() ? '' : defaultAddress()));
  const [lookup, setLookup] = useState<AddressLookup>('pending');
  const [tsMode, setTsMode] = useState<TailscaleMode>('off');
  const [auto, setAuto] = useState<null | 'tailscale-https' | 'tailscale' | 'lan' | 'none'>(null);
  const typed = useRef(hasChosenAddress());
  // A `tailscale serve` https address of this computer (with the base path), offered when the field holds plain http.
  const [tsHttps, setTsHttps] = useState<string | null>(null);
  // For the Tailscale group: the first serve origin (no base path) and the raw TCP forwards to the daemon.
  const [serveOrigin, setServeOrigin] = useState<string | null>(null);
  const [tcpForward, setTcpForward] = useState<number[]>([]);
  const [funnelOrigin, setFunnelOrigin] = useState(false);
  const [serveClash, setServeClash] = useState<number[]>([]);
  const [pair, setPair] = useState<{ code: string; expiresAt: number } | null>(null);
  const [qr, setQr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  // Tick while a code is live, so the "expires in" line counts down and the code clears on expiry.
  useEffect(() => {
    if (!pair) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [pair]);
  const live = pair && pair.expiresAt > now ? pair : null;

  useEffect(() => {
    // No QR code for an address that is not usable (review 4, E-2): the code must not go to another host.
    if (!live || !isUsableAddress(address)) { setQr(null); return; }
    let on = true;
    // Loaded on demand: the QR library is not needed at launch.
    import('qrcode').then(({ default: QRCode }) => QRCode.toDataURL(pairLink(address, live.code), { width: 220, margin: 1 }))
      .then((url) => { if (on) setQr(url); })
      .catch(() => { if (on) setQr(null); });
    return () => { on = false; };
  }, [live, address]);

  useEffect(() => {
    // Fill: the page is on localhost and the user chose nothing. Suggest: the field holds a plain http address
    // (the page's own LAN or tailnet address, or one the user saved), so the https address is offered as a button.
    const fill = loopbackPage && !typed.current;
    const suggest = !fill && isPlainHttpAddress(address);
    let on = true;
    // One lookup at open, in every case: the Tailscale group below needs the serve origins too.
    let failed = false;
    api.getAccessAddresses()
      .catch(() => { failed = true; return { tailscale: [] as string[], lan: [] as string[], tailscaleHttps: [] as string[], tailscaleTcpForward: [] as number[], tailscaleFunnel: [] as string[], tailscaleServeClash: [] as number[] }; })
      .then((r) => {
        if (!on) return;
        setLookup(failed ? 'failed' : 'ok');
        // An https origin has no daemon port of its own: `tailscale serve` ends TLS on 443 or the port it names.
        const https = r.tailscaleHttps?.[0];
        setServeOrigin(https ?? null);
        setTcpForward(r.tailscaleTcpForward ?? []);
        setFunnelOrigin(!https && (r.tailscaleFunnel ?? []).length > 0);
        setServeClash(r.tailscaleServeClash ?? []);
        if (https && (fill || suggest)) setTsHttps(`${https}${BASE}`);
        if (!fill || typed.current) return;
        if (https) { setAddress(`${https}${BASE}`); setAuto('tailscale-https'); return; }
        const ts = r.tailscale[0];
        const lan = r.lan[0];
        const host = ts ?? lan;
        // Nothing found: the page's own address again, and the note asks for one.
        if (!host) { setAddress(defaultAddress()); setAuto('none'); return; }
        setAddress(phoneAddress(location, host, BASE));
        setAuto(ts ? 'tailscale' : 'lan');
      });
    return () => { on = false; };
    // Once, at open: the lookup answers for the page's own address and the saved one.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loopbackPage]);

  function saveAddress(v: string) {
    typed.current = true;
    setAuto(null);
    setAddress(v);
    try { localStorage.setItem(PAIR_ADDRESS_KEY, v); } catch { /* ignore */ }
  }

  async function makeCode() {
    setBusy(true); setError(null);
    try {
      const p = await api.makePairCode();
      setNow(Date.now());
      setPair(p);
    } catch (e) {
      setPair(null);
      setError(e instanceof ApiError && e.status === 404
        ? 'Sign-in codes are not available on this Dispatch.'
        : 'Could not make a code. Try again.');
    } finally { setBusy(false); }
  }

  const secondsLeft = live ? Math.max(0, Math.ceil((live.expiresAt - now) / 1000)) : 0;
  const mm = Math.floor(secondsLeft / 60);
  const ss = String(secondsLeft % 60).padStart(2, '0');
  const isMobile = useIsMobile();
  const page = useSubPage('devices');
  const subPage = page.openId !== null;
  const note: React.CSSProperties = { fontSize: fontVar(12), lineHeight: 1.5, color: 'var(--color-text-tertiary)' };
  // The field waits for the lookup to fill it (a localhost page, nothing chosen, nothing typed yet).
  const filling = lookup === 'pending' && loopbackPage && !typed.current;

  const tokenDisclosure = (
    <SettingsDisclosure label="Access token" hint="The key behind every sign-in. It is never shown here.">
      <SettingsRow label="Print it" hint="In a terminal on this computer, not in a Dispatch thread." control={<span style={codeChip}>dispatch access</span>} />
      <SettingsRow label="Make a new one" hint="Signs out every device at once." control={<span style={codeChip}>dispatch access rotate</span>} />
    </SettingsDisclosure>
  );

  return (
    <div ref={page.top}>
    <SettingsPage intro={subPage ? undefined : 'A phone or another computer signs in once, with a code from here. This computer needs no sign-in.'}>
      {!subPage && (
        <SettingsGroup title="Sign in a phone">
          <SettingsRow label="Address the phone will use" hint="It goes into the QR code. Use one the phone can reach.">
            <AddressField value={address} onChange={saveAddress} phone={isMobile} pending={filling} />
            {loopbackPage && auto && (
              <div data-testid="loopback-note" style={{ ...note, marginTop: -2 }}>
                {auto === 'none'
                  ? 'A phone cannot open localhost, and no other address was found. Type the address the phone will use.'
                  : `A phone cannot open localhost, so Dispatch filled in this computer's ${auto === 'tailscale-https' ? 'Tailscale https' : auto === 'tailscale' ? 'Tailscale' : 'Wi-Fi'} address.`}
              </div>
            )}
            {tsHttps && isPlainHttpAddress(address) && (
              <div data-testid="https-suggestion" style={{ ...note, marginTop: -2, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <span>On plain http the phone's browser gives no microphone, so dictation does not work.</span>
                <Button variant="secondary" size="sm" onClick={() => saveAddress(tsHttps)}>Use the Tailscale https address</Button>
              </div>
            )}
          </SettingsRow>
          <SettingsRow label="Sign-in code" hint="Works once, for 5 minutes."
            control={(
              <Button variant="primary" size="sm" disabled={busy || !isUsableAddress(address)} onClick={() => void makeCode()}>
                {live ? 'New code' : 'Make a code'}
              </Button>
            )}>
            {!filling && !isUsableAddress(address) && (
              <div data-testid="address-invalid" style={note}>Use an address that starts with http:// or https://.</div>
            )}
            {error && <div role="alert" style={{ fontSize: fontVar(12.5), color: 'var(--color-status-red)' }}>{error}</div>}
            {live && (
              <div
                data-testid="pair-code-card"
                style={{
                  display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 12, padding: '18px 14px 14px',
                  background: 'var(--color-elevated)', border: '1px solid var(--color-border-strong)', borderRadius: 'var(--radius-md)',
                }}
              >
                <div data-testid="pair-code" style={{ font: `600 ${fontVar(28)} var(--font-mono)`, letterSpacing: '3px', color: 'var(--color-text-primary)', userSelect: 'all', whiteSpace: 'nowrap' }}>{live.code}</div>
                <div style={{ fontSize: fontVar(12), color: 'var(--color-text-tertiary)', marginTop: -6 }}>Expires in {mm}:{ss}. One use.</div>
                {/* literal color: a QR code needs a white quiet zone to scan, in every theme */}
                {qr && <img src={qr} alt="QR code: scan with the phone's camera to sign in" width={180} height={180} style={{ borderRadius: 'var(--radius-md)', background: '#fff', padding: 6, flexShrink: 0 }} />}
                <ol style={{ margin: 0, paddingLeft: 18, fontSize: fontVar(12.5), lineHeight: 1.6, color: 'var(--color-text-secondary)', alignSelf: 'stretch', overflowWrap: 'anywhere' }}>
                  <li>Scan the QR code with the phone's camera and open the link.</li>
                  {isUsableAddress(address) && (
                    <li>Or open <span style={{ fontFamily: 'var(--font-mono)' }}>{address.trim()}</span> on the phone, tap <b>Enter a code</b>, and type the code.</li>
                  )}
                </ol>
                <Button variant="ghost" size="sm" style={{ alignSelf: 'flex-end' }} onClick={() => { setPair(null); setError(null); }}>Clear code</Button>
              </div>
            )}
          </SettingsRow>
        </SettingsGroup>
      )}
      {!subPage && <TailscaleAccessGroup httpsOrigin={serveOrigin} tcpForward={tcpForward} lookup={lookup} onModeChange={setTsMode} funnelOrigin={funnelOrigin} serveClash={serveClash} />}
      <DevicesList tailscaleOn={tsMode !== 'off'} openId={page.openId} onOpen={page.open} onClose={page.close} onRenamed={page.retitle} backLink={page.backLink} extra={tokenDisclosure} />
    </SettingsPage>
    </div>
  );
}
