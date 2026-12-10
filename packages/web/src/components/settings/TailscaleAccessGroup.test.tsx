import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { TailscaleAccessGroup, TS_HINT_OFF, TS_HINT_ON, TS_LABEL, TS_NO_WIDEN } from './TailscaleAccessGroup';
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
    expect(screen.getByText(`Recommended. ${ORIGIN}`)).toBeInTheDocument();
    resolve({ mode: 'serve', mayWiden: true });
    await waitFor(() => expect(within(group).getByRole('radio', { name: 'https only' })).not.toBeDisabled());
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
