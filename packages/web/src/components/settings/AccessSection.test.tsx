import { render, screen, fireEvent, waitFor, act, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { AccessSection, pairLink, PAIR_ADDRESS_KEY, isLoopbackHost, phoneAddress, isUsableAddress, cleanAddress } from './AccessSection';
import { api, ApiError } from '../../api/client';

vi.mock('qrcode', () => ({ default: { toDataURL: vi.fn() } }));
vi.mock('../../api/client', async (orig) => {
  const real = await orig<typeof import('../../api/client')>();
  return { ...real, api: { ...real.api, makePairCode: vi.fn(), getAccessAddresses: vi.fn().mockResolvedValue({ tailscale: [], lan: [] }), getTailscaleAccess: vi.fn().mockResolvedValue({ mode: 'off', mayWiden: true, running: true }), setTailscaleAccess: vi.fn(), getDevices: vi.fn().mockResolvedValue({ devices: [], currentDeviceId: null, legacyOpen: false }), getPushSubscriptions: vi.fn().mockResolvedValue({ subscriptions: [] }) } };
});

beforeEach(async () => {
  try { localStorage.clear(); } catch { /* ignore */ }
  ((await import('qrcode')).default.toDataURL as any).mockResolvedValue('data:image/png;base64,QR');
});
afterEach(() => { (api.makePairCode as any).mockReset(); vi.useRealTimers(); });

/** "Make a code" waits for the address lookup on a localhost page (review 2, design 3). */
async function readyMakeCode() {
  const b = screen.getByRole('button', { name: 'Make a code' });
  await waitFor(() => expect(b).not.toBeDisabled());
  return b;
}

describe('pairLink', () => {
  it('puts the code in the fragment and trims a trailing slash', () => {
    expect(pairLink('https://d.example.com/', 'ABCD-EFGH')).toBe('https://d.example.com/#code=ABCD-EFGH');
  });
});

describe('<AccessSection>', () => {
  it('makes a code, shows it big with a QR code of the address link, and counts down', async () => {
    (api.makePairCode as any).mockResolvedValue({ code: 'ABCD-EFGH', expiresAt: Date.now() + 5 * 60_000 });
    render(<AccessSection />);
    fireEvent.change(screen.getByLabelText('Address the phone will use'), { target: { value: 'https://d.example.com' } });
    fireEvent.click(await readyMakeCode());
    expect(await screen.findByTestId('pair-code')).toHaveTextContent('ABCD-EFGH');
    expect(screen.getByText(/Expires in [45]:\d\d\. One use\./)).toBeInTheDocument();
    const QRCode = (await import('qrcode')).default;
    await waitFor(() => expect(QRCode.toDataURL).toHaveBeenCalledWith('https://d.example.com/#code=ABCD-EFGH', expect.anything()));
    expect(await screen.findByAltText(/scan with the phone/i)).toHaveAttribute('src', 'data:image/png;base64,QR');
    // The address is remembered for next time.
    expect(localStorage.getItem(PAIR_ADDRESS_KEY)).toBe('https://d.example.com');
    // The button now offers a replacement.
    expect(screen.getByRole('button', { name: 'New code' })).toBeInTheDocument();
  });

  it('drops an expired code from the screen', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    (api.makePairCode as any).mockResolvedValue({ code: 'ABCD-EFGH', expiresAt: Date.now() + 1500 });
    render(<AccessSection />);
    fireEvent.click(await readyMakeCode());
    expect(await screen.findByTestId('pair-code')).toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(2600); });
    expect(screen.queryByTestId('pair-code')).not.toBeInTheDocument();
  });

  it('says so when codes are not available (hosted box: 404)', async () => {
    (api.makePairCode as any).mockRejectedValue(new ApiError('POST /api/access/pair-code failed: 404', 404));
    render(<AccessSection />);
    fireEvent.click(await readyMakeCode());
    expect(await screen.findByRole('alert')).toHaveTextContent(/not available/);
  });

  it('the old "needs no sign-in" note is gone; the Tailscale group says what the switch does', async () => {
    render(<AccessSection />);
    expect(screen.queryByTestId('address-tailscale-note')).not.toBeInTheDocument();
    expect(await screen.findByRole('switch', { name: 'Let my Tailscale devices in without sign-in' })).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByText('Each device signs in one time with a code, and you can revoke it.')).toBeInTheDocument();
  });

  it('never shows the token: the token details sit closed in a disclosure that points at the CLI', () => {
    render(<AccessSection />);
    const more = screen.getByRole('button', { name: /Access token/ });
    expect(more).toHaveAttribute('aria-expanded', 'false');
    expect(more).toHaveTextContent(/never shown here/);
    fireEvent.click(more);
    expect(screen.getByText('dispatch access')).toBeInTheDocument();
    expect(screen.getByText('dispatch access rotate')).toBeInTheDocument();
  });

  it('puts the address and the code in one "Sign in a phone" group', () => {
    render(<AccessSection />);
    const g = screen.getByRole('group', { name: 'Sign in a phone' });
    expect(within(g).getByLabelText('Address the phone will use')).toBeInTheDocument();
    expect(within(g).getByRole('button', { name: 'Make a code' })).toBeInTheDocument();
  });

  it('clears a live code from the screen', async () => {
    (api.makePairCode as any).mockResolvedValue({ code: 'ABCD-EFGH', expiresAt: Date.now() + 5 * 60_000 });
    render(<AccessSection />);
    fireEvent.click(await readyMakeCode());
    await screen.findByTestId('pair-code');
    fireEvent.click(screen.getByRole('button', { name: 'Clear code' }));
    expect(screen.queryByTestId('pair-code')).toBeNull();
  });
});

describe('<AccessSection> devices', () => {
  it('shows the signed-in devices group under the code', async () => {
    render(<AccessSection />);
    expect(await screen.findByText(/No device has signed in yet/)).toBeInTheDocument();
    expect(screen.getByText('Signed-in devices')).toBeInTheDocument();
  });
});

describe('isLoopbackHost', () => {
  it.each([['localhost', true], ['LOCALHOST', true], ['127.0.0.1', true], ['127.5.6.7', true], ['::1', true], ['[::1]', true],
    ['localhost.', true], ['::ffff:127.0.0.1', true], ['[::ffff:7f00:1]', true], ['::ffff:7f12:3456', true], ['0.0.0.0', true], ['::ffff:c0a8:43c', false],
    ['192.168.4.60', false], ['mac.tail1.ts.net', false], ['100.96.27.65', false], ['localhost.example.com', false]])('%s -> %s', (h, want) => {
    expect(isLoopbackHost(h as string)).toBe(want);
  });
});

describe('isLoopbackAddress forms a browser can produce', () => {
  it('a page address that the URL parser rewrites to IPv4-mapped hex is still loopback', async () => {
    const { isLoopbackAddress } = await import('./AccessSection');
    expect(isLoopbackAddress('http://[::ffff:127.0.0.1]:3456')).toBe(true);
    expect(isLoopbackAddress('http://localhost.:3456')).toBe(true);
    expect(isLoopbackAddress('localhost:3494')).toBe(true);
    expect(isLoopbackAddress('http://192.168.4.60:3494')).toBe(false);
  });
});

describe('phoneAddress', () => {
  it('keeps the scheme and port, swaps the host, and keeps the base path', () => {
    expect(phoneAddress({ protocol: 'http:', port: '3494' }, '100.96.27.65', '')).toBe('http://100.96.27.65:3494');
    expect(phoneAddress({ protocol: 'https:', port: '' }, '192.168.4.60', '/d')).toBe('https://192.168.4.60/d');
  });
});

describe('<AccessSection> address for the phone', () => {
  const setOrigin = (href: string) => {
    const u = new URL(href);
    Object.defineProperty(window, 'location', { configurable: true, value: { origin: u.origin, protocol: u.protocol, hostname: u.hostname, port: u.port, href } });
  };
  const realLocation = window.location;
  afterEach(() => { Object.defineProperty(window, 'location', { configurable: true, value: realLocation }); });
  const box = () => screen.getByLabelText('Address the phone will use') as HTMLInputElement;

  it('on localhost, fills in the Tailscale address (preferred) with the same scheme and port, and says so', async () => {
    setOrigin('http://localhost:3494/');
    (api.getAccessAddresses as any).mockResolvedValue({ tailscale: ['100.96.27.65'], lan: ['192.168.4.60'] });
    render(<AccessSection />);
    await waitFor(() => expect(box().value).toBe('http://100.96.27.65:3494'));
    expect(screen.getByTestId('loopback-note')).toHaveTextContent(/phone cannot open localhost/i);
    expect(screen.getByTestId('loopback-note')).toHaveTextContent(/filled in/i);
  });

  it('with no Tailscale, falls back to the Wi-Fi address', async () => {
    setOrigin('http://127.0.0.1:3494/');
    (api.getAccessAddresses as any).mockResolvedValue({ tailscale: [], lan: ['192.168.4.60'] });
    render(<AccessSection />);
    await waitFor(() => expect(box().value).toBe('http://192.168.4.60:3494'));
  });

  it('with no reachable address, leaves the box and asks the user to type one', async () => {
    setOrigin('http://localhost:3494/');
    (api.getAccessAddresses as any).mockResolvedValue({ tailscale: [], lan: [] });
    render(<AccessSection />);
    expect(await screen.findByText(/type the address the phone will use/i)).toBeInTheDocument();
    expect(box().value).toBe('http://localhost:3494');
  });

  it('when the lookup fails, behaves as if no address was found', async () => {
    setOrigin('http://localhost:3494/');
    (api.getAccessAddresses as any).mockRejectedValue(new ApiError('x', 500));
    render(<AccessSection />);
    expect(await screen.findByText(/type the address the phone will use/i)).toBeInTheDocument();
  });

  it('treats a saved loopback address as unset', async () => {
    setOrigin('http://localhost:3494/');
    localStorage.setItem(PAIR_ADDRESS_KEY, 'http://localhost:3494');
    (api.getAccessAddresses as any).mockResolvedValue({ tailscale: ['100.96.27.65'], lan: [] });
    render(<AccessSection />);
    await waitFor(() => expect(box().value).toBe('http://100.96.27.65:3494'));
  });

  it('a saved address that is not loopback wins, and the lookup does not overwrite it', async () => {
    setOrigin('http://localhost:3494/');
    localStorage.setItem(PAIR_ADDRESS_KEY, 'https://d.example.com');
    (api.getAccessAddresses as any).mockResolvedValue({ tailscale: ['100.96.27.65'], lan: [] });
    render(<AccessSection />);
    await new Promise((r) => setTimeout(r, 30));
    expect(box().value).toBe('https://d.example.com');
    expect(screen.queryByTestId('loopback-note')).not.toBeInTheDocument();
  });

  it('an address the user types before the lookup returns is not overwritten', async () => {
    setOrigin('http://localhost:3494/');
    let resolve!: (v: any) => void;
    (api.getAccessAddresses as any).mockReturnValue(new Promise((r) => { resolve = r; }));
    render(<AccessSection />);
    fireEvent.change(box(), { target: { value: 'https://mine.example.com' } });
    resolve({ tailscale: ['100.96.27.65'], lan: [] });
    await new Promise((r) => setTimeout(r, 30));
    expect(box().value).toBe('https://mine.example.com');
  });

  it('does not save the filled-in address, so it is looked up again next time', async () => {
    setOrigin('http://localhost:3494/');
    (api.getAccessAddresses as any).mockResolvedValue({ tailscale: ['100.96.27.65'], lan: [] });
    render(<AccessSection />);
    await waitFor(() => expect(box().value).toBe('http://100.96.27.65:3494'));
    expect(localStorage.getItem(PAIR_ADDRESS_KEY)).toBeNull();
  });

  it('on a non-loopback plain-http origin, shows no note and fills nothing in', async () => {
    setOrigin('http://192.168.4.60:3494/');
    (api.getAccessAddresses as any).mockResolvedValue({ tailscale: ['100.96.27.65'], lan: ['192.168.4.60'] });
    render(<AccessSection />);
    await new Promise((r) => setTimeout(r, 30));
    expect(box().value).toBe('http://192.168.4.60:3494');
    expect(screen.queryByTestId('loopback-note')).not.toBeInTheDocument();
    expect(screen.queryByTestId('https-suggestion')).not.toBeInTheDocument(); // no https origin: nothing to offer
  });

  it('on localhost, the Tailscale https origin comes first, with no daemon port, and the note names it', async () => {
    setOrigin('http://localhost:3494/');
    (api.getAccessAddresses as any).mockResolvedValue({
      tailscale: ['100.96.27.65'], lan: ['192.168.4.60'], tailscaleHttps: ['https://mini.tail1a2b.ts.net', 'https://mini.tail1a2b.ts.net:8443'], tailscaleFunnel: [],
    });
    render(<AccessSection />);
    await waitFor(() => expect(box().value).toBe('https://mini.tail1a2b.ts.net'));
    expect(screen.getByTestId('loopback-note')).toHaveTextContent("this computer's Tailscale https address");
    expect(screen.queryByTestId('https-suggestion')).not.toBeInTheDocument();
    expect(localStorage.getItem(PAIR_ADDRESS_KEY)).toBeNull();
  });

  it('a Funnel origin is never filled in: the plain Tailscale address is', async () => {
    setOrigin('http://localhost:3494/');
    (api.getAccessAddresses as any).mockResolvedValue({ tailscale: ['100.96.27.65'], lan: [], tailscaleHttps: [], tailscaleFunnel: ['https://mini.tail1a2b.ts.net'] });
    render(<AccessSection />);
    await waitFor(() => expect(box().value).toBe('http://100.96.27.65:3494'));
  });

  it('on a plain-http LAN page, offers the Tailscale https address as a button; a click saves it', async () => {
    setOrigin('http://192.168.4.60:3494/');
    (api.getAccessAddresses as any).mockResolvedValue({ tailscale: ['100.96.27.65'], lan: ['192.168.4.60'], tailscaleHttps: ['https://mini.tail1a2b.ts.net'] });
    render(<AccessSection />);
    const hint = await screen.findByTestId('https-suggestion');
    expect(box().value).toBe('http://192.168.4.60:3494'); // not changed until the owner says so
    fireEvent.click(within(hint).getByRole('button', { name: 'Use the Tailscale https address' }));
    expect(box().value).toBe('https://mini.tail1a2b.ts.net');
    expect(localStorage.getItem(PAIR_ADDRESS_KEY)).toBe('https://mini.tail1a2b.ts.net');
    expect(screen.queryByTestId('https-suggestion')).not.toBeInTheDocument();
  });

  it('a saved plain-http address gets the same offer, also on localhost', async () => {
    setOrigin('http://localhost:3494/');
    localStorage.setItem(PAIR_ADDRESS_KEY, 'http://192.168.4.60:3494');
    (api.getAccessAddresses as any).mockResolvedValue({ tailscale: ['100.96.27.65'], lan: [], tailscaleHttps: ['https://mini.tail1a2b.ts.net'] });
    render(<AccessSection />);
    expect(await screen.findByTestId('https-suggestion')).toBeInTheDocument();
    expect(box().value).toBe('http://192.168.4.60:3494');
  });

  it('on an https page, the field keeps the page address and offers nothing', async () => {
    setOrigin('https://mini.tail1a2b.ts.net/');
    (api.getAccessAddresses as any).mockResolvedValue({ tailscale: ['100.96.27.65'], lan: [], tailscaleHttps: ['https://mini.tail1a2b.ts.net:8443'] });
    render(<AccessSection />);
    await new Promise((r) => setTimeout(r, 30));
    expect(box().value).toBe('https://mini.tail1a2b.ts.net');
    expect(screen.queryByTestId('https-suggestion')).not.toBeInTheDocument();
  });
});

describe('<AccessSection> review 2 design', () => {
  it('design 3: on localhost with nothing chosen, the field is empty and Make a code waits until the address is in', async () => {
    let answer!: (v: unknown) => void;
    (api.getAccessAddresses as any).mockReturnValueOnce(new Promise((r) => { answer = r; }));
    render(<AccessSection />);
    const field = screen.getByRole('textbox', { name: 'Address the phone will use' }) as HTMLTextAreaElement;
    expect(field.value).toBe('');
    expect(field.placeholder).toBe('Finding an address…');
    expect(screen.getByRole('button', { name: 'Make a code' })).toBeDisabled();
    await act(async () => { answer({ tailscale: [], lan: [], tailscaleHttps: ['https://a-very-long-machine-name-here.tail1a2b3c4d.ts.net'] }); });
    await waitFor(() => expect(field.value).toBe('https://a-very-long-machine-name-here.tail1a2b3c4d.ts.net'));
    expect(screen.getByRole('button', { name: 'Make a code' })).not.toBeDisabled();
  });

  it('design 2: the field wraps a long address and types no new line', async () => {
    render(<AccessSection />);
    const field = screen.getByRole('textbox', { name: 'Address the phone will use' }) as HTMLTextAreaElement;
    expect(field.tagName).toBe('TEXTAREA');
    expect(field.style.overflowWrap).toBe('anywhere');
    expect(field.style.resize).toBe('none');
    fireEvent.change(field, { target: { value: 'https://a.example\n.com' } });
    expect(field.value).toBe('https://a.example.com');
  });

  it('design 1: the devices note follows the Tailscale switch', async () => {
    (api.getTailscaleAccess as any).mockResolvedValueOnce({ mode: 'serve', mayWiden: true, running: true });
    render(<AccessSection />);
    expect(await screen.findByText(/Tailscale devices that the switch lets in are not listed/)).toBeInTheDocument();
  });
});

describe('the address check (security review 3, G)', () => {
  it('isUsableAddress: http or https, a host, no user name or password', () => {
    expect(isUsableAddress('https://mac.example.ts.net')).toBe(true);
    expect(isUsableAddress('http://192.168.1.5:3456')).toBe(true);
    for (const bad of ['', 'mac.local:3456', 'javascript:alert(1)', 'ftp://x.example', 'https://user:pw@x.example', 'https://user@x.example', 'http://']) {
      expect(isUsableAddress(bad)).toBe(false);
    }
  });
  it('cleanAddress removes tabs, line breaks, U+2028/U+2029 and bidi controls', () => {
    expect(cleanAddress('https://a.example\t\r\n\u2028\u2029\u202E\u2066\u200F/x')).toBe('https://a.example/x');
  });
  it('a pasted address without a scheme: no code, one calm line; with https it may make a code', async () => {
    render(<AccessSection />);
    const field = screen.getByRole('textbox', { name: 'Address the phone will use' });
    fireEvent.change(field, { target: { value: 'mac.local:3456' } });
    const button = screen.getByRole('button', { name: 'Make a code' });
    expect(button).toBeDisabled();
    expect(screen.getByTestId('address-invalid')).toHaveTextContent('Use an address that starts with http:// or https://.');
    fireEvent.change(field, { target: { value: 'https://mac.example\u202E.ts.net' } });
    expect((field as HTMLTextAreaElement).value).toBe('https://mac.example.ts.net');
    expect(button).not.toBeDisabled();
    expect(screen.queryByTestId('address-invalid')).toBeNull();
  });
});

describe('the address check, review 4 E-1 to E-3', () => {
  it.each([
    ['https://good.example\\@evil.example', false],
    ['https://user@good.example', false],
    ['https://good.example⁄evil.example', false], // fraction slash
    ['https://аpple.com', false], // Cyrillic a
    ['https://good.example/?x=1', false],
    ['https://good.example/#x', false],
    ['http://0x7f.1:3456', false], // the parser writes 127.0.0.1
    ['HTTPS://MAC.Example.TS.NET', true],
    ['https://mac.example.ts.net/dispatch', true],
    ['https://mac.example.ts.net:8443/', true],
    ['https://mac.example.ts.net:443', true],
    ['http://[::1]:3456', true],
    ['http://192.168.1.5:3456', true],
  ])('%s -> %s', (value, want) => {
    expect(isUsableAddress(value)).toBe(want);
  });

  it('E-2: while a code is live, an edit to an unusable address removes the QR code and the address line', async () => {
    (api.makePairCode as any).mockResolvedValue({ code: 'ABCD-EFGH', expiresAt: Date.now() + 5 * 60_000 });
    render(<AccessSection />);
    const field = screen.getByLabelText('Address the phone will use');
    fireEvent.change(field, { target: { value: 'https://d.example.com' } });
    fireEvent.click(await readyMakeCode());
    expect(await screen.findByAltText(/QR code/)).toBeInTheDocument();
    fireEvent.change(field, { target: { value: 'https://d.example.com\\@evil.example' } });
    await waitFor(() => expect(screen.queryByAltText(/QR code/)).toBeNull());
    expect(screen.queryByText(/Or open/)).toBeNull();
    expect(screen.getByTestId('address-invalid')).toHaveTextContent('Use an address that starts with http:// or https://.');
    fireEvent.change(field, { target: { value: 'https://d.example.com' } });
    expect(await screen.findByAltText(/QR code/)).toBeInTheDocument();
  });
});
