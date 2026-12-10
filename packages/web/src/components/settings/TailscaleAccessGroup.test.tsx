import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { TailscaleAccessGroup, TS_CLASH_HINT, TS_FUNNEL_ONLY, TS_HINT_OFF, TS_HINT_ON, TS_LABEL, TS_NO_WIDEN, tsClashLine } from './TailscaleAccessGroup';
import { api, ApiError } from '../../api/client';

vi.mock('../../api/client', async (orig) => {
  const real = await orig<typeof import('../../api/client')>();
  return { ...real, api: { ...real.api, getTailscaleAccess: vi.fn(), setTailscaleAccess: vi.fn() } };
});

const ORIGIN = 'https://mini.tail1a2b.ts.net';
const get = api.getTailscaleAccess as unknown as ReturnType<typeof vi.fn>;
const set = api.setTailscaleAccess as unknown as ReturnType<typeof vi.fn>;
const sw = () => screen.findByRole('switch', { name: TS_LABEL });

beforeEach(() => { get.mockReset(); set.mockReset(); });

describe('<TailscaleAccessGroup>', () => {
  it('off: the switch is off, the off hint shows, no address choice', async () => {
    get.mockResolvedValue({ mode: 'off', mayWiden: true, running: true });
    render(<TailscaleAccessGroup httpsOrigin={ORIGIN} tcpForward={[]} />);
    expect(await sw()).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByText(TS_HINT_OFF)).toBeInTheDocument();
    expect(screen.queryByRole('radiogroup', { name: 'Addresses' })).not.toBeInTheDocument();
  });

  it('turning it on picks https only when an https origin exists, at once (optimistic), and names the origin', async () => {
    get.mockResolvedValue({ mode: 'off', mayWiden: true, running: true });
    let resolve!: (v: unknown) => void;
    set.mockReturnValue(new Promise((r) => { resolve = r; }));
    render(<TailscaleAccessGroup httpsOrigin={ORIGIN} tcpForward={[]} />);
    fireEvent.click(await sw());
    expect(set).toHaveBeenCalledWith('serve');
    expect(await sw()).toHaveAttribute('aria-checked', 'true'); // before the answer
    expect(screen.getByText(TS_HINT_ON)).toBeInTheDocument();
    const group = screen.getByRole('radiogroup', { name: 'Addresses' });
    expect(within(group).getByRole('radio', { name: 'https only' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByTestId('tailscale-https-origin')).toHaveTextContent(ORIGIN);
    // The controls stay enabled while it saves (a disabled control drops the keyboard focus); a wider press waits.
    expect(await sw()).not.toBeDisabled();
    fireEvent.click(within(group).getByRole('radio', { name: 'All Tailscale addresses' }));
    expect(set).toHaveBeenCalledTimes(1);
    resolve({ mode: 'serve', mayWiden: true });
    await waitFor(() => expect(within(group).getByRole('radio', { name: 'https only' })).toHaveAttribute('aria-checked', 'true'));
    expect(set).toHaveBeenCalledTimes(1);
  });

  it('with no https origin, turning it on picks all addresses; https only says how to get one', async () => {
    get.mockResolvedValue({ mode: 'off', mayWiden: true, running: true });
    set.mockResolvedValue({ mode: 'direct', mayWiden: true });
    render(<TailscaleAccessGroup httpsOrigin={null} tcpForward={[]} />);
    fireEvent.click(await sw());
    expect(set).toHaveBeenCalledWith('direct');
    expect(await screen.findByText('Also plain http. On a network that you do not trust, a page can act as you.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('radio', { name: 'https only' }));
    expect(await screen.findByText('No https address. Run tailscale serve for this port.')).toBeInTheDocument();
  });

  it('a failed change rolls back and says so', async () => {
    get.mockResolvedValue({ mode: 'off', mayWiden: true, running: true });
    set.mockRejectedValue(new ApiError('x', 500));
    render(<TailscaleAccessGroup httpsOrigin={ORIGIN} tcpForward={[]} />);
    fireEvent.click(await sw());
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not change this. Try again.');
    expect(await sw()).toHaveAttribute('aria-checked', 'false');
  });

  it('a 403 (may not widen) rolls back with the reason', async () => {
    get.mockResolvedValue({ mode: 'serve', mayWiden: true, running: true });
    set.mockRejectedValue(new ApiError('x', 403, undefined, TS_NO_WIDEN));
    render(<TailscaleAccessGroup httpsOrigin={ORIGIN} tcpForward={[]} />);
    fireEvent.click(await screen.findByRole('radio', { name: 'All Tailscale addresses' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(TS_NO_WIDEN);
    expect(screen.getByRole('radio', { name: 'https only' })).toHaveAttribute('aria-checked', 'true');
  });

  it('a caller that may not widen: off is locked with the reason', async () => {
    get.mockResolvedValue({ mode: 'off', mayWiden: false, running: true });
    render(<TailscaleAccessGroup httpsOrigin={ORIGIN} tcpForward={[]} />);
    expect(await sw()).toBeDisabled();
    expect(screen.getByTestId('tailscale-reason')).toHaveTextContent(TS_NO_WIDEN);
  });

  it('a caller that may not widen: on, it may still turn it off or narrow it, not widen it', async () => {
    get.mockResolvedValue({ mode: 'serve', mayWiden: false, running: true });
    set.mockResolvedValue({ mode: 'off', mayWiden: false });
    render(<TailscaleAccessGroup httpsOrigin={ORIGIN} tcpForward={[]} />);
    expect(await sw()).not.toBeDisabled();
    expect(screen.getByRole('radio', { name: 'All Tailscale addresses' })).toBeDisabled();
    fireEvent.click(await sw());
    expect(set).toHaveBeenCalledWith('off');
  });

  it('no Tailscale on this computer: one calm line, the switch disabled', async () => {
    get.mockResolvedValue({ mode: 'off', mayWiden: true, running: false });
    render(<TailscaleAccessGroup httpsOrigin={null} tcpForward={[]} />);
    expect(await sw()).toBeDisabled();
    expect(screen.getByText('Tailscale is not running on this computer.')).toBeInTheDocument();
    expect(screen.queryByRole('radiogroup')).not.toBeInTheDocument();
  });

  it('a raw TCP forward to Dispatch shows one warning line', async () => {
    get.mockResolvedValue({ mode: 'off', mayWiden: true, running: true });
    render(<TailscaleAccessGroup httpsOrigin={ORIGIN} tcpForward={[5000]} />);
    expect(await screen.findByTestId('tailscale-tcp-warning')).toHaveTextContent('port 5000 straight to Dispatch');
  });

  it('an older daemon (404): no group at all', async () => {
    get.mockRejectedValue(new ApiError('x', 404));
    const { container } = render(<TailscaleAccessGroup httpsOrigin={ORIGIN} tcpForward={[]} />);
    await new Promise((r) => setTimeout(r, 20));
    expect(container).toBeEmptyDOMElement();
  });
});

describe('<TailscaleAccessGroup> review 2', () => {
  it('finding 2: with Tailscale not running, the owner can still turn it off and narrow it', async () => {
    get.mockResolvedValue({ mode: 'direct', mayWiden: true, running: false });
    set.mockResolvedValue({ mode: 'serve', mayWiden: true });
    render(<TailscaleAccessGroup httpsOrigin={null} tcpForward={[]} />);
    expect(await sw()).not.toBeDisabled();
    expect(screen.getByTestId('tailscale-reason')).toHaveTextContent('Tailscale is not running on this computer. Turn this off to keep it closed when Tailscale starts again.');
    fireEvent.click(screen.getByRole('radio', { name: 'https only' }));
    expect(set).toHaveBeenCalledWith('serve');
  });

  it('finding 6: while the address lookup runs, the switch cannot be turned on; a failed lookup picks https only', async () => {
    get.mockResolvedValue({ mode: 'off', mayWiden: true, running: true });
    set.mockResolvedValue({ mode: 'serve', mayWiden: true });
    const { rerender } = render(<TailscaleAccessGroup httpsOrigin={null} tcpForward={[]} lookup="pending" />);
    expect(await sw()).toBeDisabled();
    rerender(<TailscaleAccessGroup httpsOrigin={null} tcpForward={[]} lookup="failed" />);
    fireEvent.click(await sw());
    expect(set).toHaveBeenCalledWith('serve');
  });

  it('finding 7: after a failed change, the group shows what the daemon says', async () => {
    get.mockResolvedValueOnce({ mode: 'off', mayWiden: true, running: true })
      .mockResolvedValueOnce({ mode: 'serve', mayWiden: true, running: true }); // saved; only the answer was lost
    set.mockRejectedValue(new ApiError('x', 502));
    render(<TailscaleAccessGroup httpsOrigin={ORIGIN} tcpForward={[]} />);
    fireEvent.click(await sw());
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not change this. Try again.');
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    expect(await sw()).toHaveAttribute('aria-checked', 'true');
  });

  it('note: an allowed host that is a tailnet name, and userspace networking, each show one warning line', async () => {
    get.mockResolvedValue({ mode: 'off', mayWiden: true, running: true, userspace: true, allowedTailnetHosts: ['mini.tail1a2b.ts.net'] });
    render(<TailscaleAccessGroup httpsOrigin={ORIGIN} tcpForward={[]} />);
    expect(await screen.findByTestId('tailscale-host-warning')).toHaveTextContent('mini.tail1a2b.ts.net is in your allowed hosts. Requests to it get in without sign-in in every position of this switch.');
    expect(screen.getByTestId('tailscale-userspace-warning')).toHaveTextContent('Tailscale uses userspace networking on this computer.');
  });

  it('design 4: the https origin has its own mono line that can wrap anywhere', async () => {
    get.mockResolvedValue({ mode: 'serve', mayWiden: true, running: true });
    const long = 'https://a-very-long-machine-name-here.tail1a2b3c4d.ts.net';
    render(<TailscaleAccessGroup httpsOrigin={long} tcpForward={[]} />);
    const line = await screen.findByTestId('tailscale-https-origin');
    expect(line).toHaveTextContent(long);
    expect(line.style.overflowWrap).toBe('anywhere');
    expect(line.style.display).toBe('block');
  });

  it('reports the saved value to the page', async () => {
    get.mockResolvedValue({ mode: 'direct', mayWiden: true, running: true });
    const seen: string[] = [];
    render(<TailscaleAccessGroup httpsOrigin={ORIGIN} tcpForward={[]} onModeChange={(m) => seen.push(m)} />);
    await waitFor(() => expect(seen).toEqual(['direct']));
  });
});

describe('<TailscaleAccessGroup> review 3, I1', () => {
  it('a press on off while a change is saved is kept and sent when that change ends', async () => {
    get.mockResolvedValue({ mode: 'off', mayWiden: true, running: true });
    let resolve!: (v: unknown) => void;
    set.mockReturnValueOnce(new Promise((r) => { resolve = r; })).mockResolvedValueOnce({ mode: 'off', mayWiden: true });
    render(<TailscaleAccessGroup httpsOrigin={ORIGIN} tcpForward={[]} />);
    fireEvent.click(await sw()); // on (serve), in flight
    fireEvent.click(await sw()); // off, while busy: narrower, so kept
    expect(await sw()).toHaveAttribute('aria-checked', 'false');
    expect(set).toHaveBeenCalledTimes(1);
    resolve({ mode: 'serve', mayWiden: true });
    await waitFor(() => expect(set).toHaveBeenCalledTimes(2));
    expect(set).toHaveBeenLastCalledWith('off');
    await waitFor(async () => expect(await sw()).toHaveAttribute('aria-checked', 'false'));
  });

  it('a change that hits the time limit re-reads the daemon value', async () => {
    get.mockResolvedValueOnce({ mode: 'off', mayWiden: true, running: true }).mockResolvedValueOnce({ mode: 'off', mayWiden: true, running: true });
    set.mockRejectedValue(new DOMException('The operation was aborted.', 'AbortError'));
    render(<TailscaleAccessGroup httpsOrigin={ORIGIN} tcpForward={[]} />);
    fireEvent.click(await sw());
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not change this. Try again.');
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    expect(await sw()).toHaveAttribute('aria-checked', 'false');
  });
});

describe('<TailscaleAccessGroup> review 4, A-1 and I-1', () => {
  it('a Funnel-only serve origin: turning it on picks https only (never plain http by itself) and says why nobody comes in yet', async () => {
    get.mockResolvedValue({ mode: 'off', mayWiden: true, running: true });
    set.mockResolvedValue({ mode: 'serve', mayWiden: true });
    render(<TailscaleAccessGroup httpsOrigin={null} funnelOrigin tcpForward={[]} />);
    fireEvent.click(await sw());
    expect(set).toHaveBeenCalledWith('serve');
    expect(await screen.findByText(TS_FUNNEL_ONLY)).toBeInTheDocument();
  });
  it('a serve port that is the daemon port: one calm warning, the switch picks https only, and no origin is offered', async () => {
    get.mockResolvedValue({ mode: 'off', mayWiden: true, running: true });
    set.mockResolvedValue({ mode: 'serve', mayWiden: true });
    render(<TailscaleAccessGroup httpsOrigin={null} serveClash={[3456]} tcpForward={[]} />);
    expect(await screen.findByTestId('tailscale-clash-warning')).toHaveTextContent(tsClashLine(3456));
    expect(tsClashLine(3456)).toBe('Dispatch cannot tell tailscale serve from a direct request when both use port 3456. Use another https port for tailscale serve.');
    fireEvent.click(await sw());
    expect(set).toHaveBeenCalledWith('serve');
    expect(screen.queryByTestId('tailscale-https-origin')).toBeNull();
    // With the switch on, the sentence still shows one time only: the selector's hint points to the warning.
    expect(await screen.findByText(TS_CLASH_HINT)).toBeInTheDocument();
    expect(screen.getAllByText(tsClashLine(3456))).toHaveLength(1);
  });
});

describe('<TailscaleAccessGroup> review 4, E-4 and E-5', () => {
  it('the PUT and the re-read both fail: the error line stays, and a queued off is still sent', async () => {
    get.mockResolvedValueOnce({ mode: 'off', mayWiden: true, running: true }).mockRejectedValueOnce(new Error('timeout'));
    let reject!: (e: unknown) => void;
    set.mockReturnValueOnce(new Promise((_r, j) => { reject = j; })).mockResolvedValueOnce({ mode: 'off', mayWiden: true });
    render(<TailscaleAccessGroup httpsOrigin={ORIGIN} tcpForward={[]} />);
    fireEvent.click(await sw()); // serve, in flight
    fireEvent.click(await sw()); // off, queued
    reject(new Error('network'));
    await waitFor(() => expect(set).toHaveBeenCalledTimes(2));
    expect(set).toHaveBeenLastCalledWith('off');
    expect(get).toHaveBeenLastCalledWith(10_000);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not change this. Try again.');
    await waitFor(async () => expect(await sw()).toHaveAttribute('aria-checked', 'false'));
  });
});
