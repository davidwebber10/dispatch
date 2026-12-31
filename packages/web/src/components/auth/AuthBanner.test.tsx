import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { test, expect, beforeEach, afterEach, describe, vi } from 'vitest';

const dismissAllAuth = vi.fn().mockResolvedValue({ completed: 3 });
const forwardAuthCallback = vi.fn();
const completeAuth = vi.fn().mockResolvedValue({});
const markAuthOpened = vi.fn().mockResolvedValue({});
vi.mock('../../api/client', () => ({
  api: {
    dismissAllAuth: () => dismissAllAuth(),
    completeAuth: (...a: unknown[]) => completeAuth(...a),
    markAuthOpened: (...a: unknown[]) => markAuthOpened(...a),
    forwardAuthCallback: (...a: unknown[]) => forwardAuthCallback(...a),
  },
}));

import { AuthBanner } from './AuthBanner';
import { useAuth } from '../../stores/auth';
import { useTabs } from '../../stores/tabs';
import { useViewing } from '../../stores/viewing';
import { useSettings } from '../../stores/settings';
import { setHostContextForTest } from '../../lib/hostContext';

beforeEach(() => {
  useAuth.setState({ requests: [] });
  useTabs.setState({ byProject: {} });
  useViewing.setState({ id: null });
});

const btn = (name: string | RegExp) => screen.getByRole('button', { name });
const openLink = () => screen.getByRole('link', { name: /Open/ });
const field = () => screen.getByLabelText('Page address') as HTMLInputElement;
/** Go from the link to the paste field. A desktop has the "Finish in your browser" step between the two. */
const toPaste = () => {
  fireEvent.click(btn('Next'));
  const viaFinish = screen.queryByRole('button', { name: 'Paste address' });
  if (viaFinish) fireEvent.click(viaFinish);
};
const pasteInField = (text: string) => fireEvent.paste(field(), { clipboardData: { getData: () => text } });

test('renders nothing when there is no pending request', () => {
  const { container } = render(<AuthBanner />);
  expect(container).toBeEmptyDOMElement();
});

test('names the site, shows its host, and offers Copy link, Open and Next', () => {
  useAuth.setState({ requests: [{ id: 'a1', url: 'https://oidc.us-east-1.amazonaws.com/authorize?client_id=abc', status: 'pending' } as any] });
  render(<AuthBanner />);
  expect(screen.getByText('Sign in to AWS')).toBeInTheDocument();
  expect(screen.getByTestId('auth-banner-host')).toHaveTextContent('oidc.us-east-1.amazonaws.com');
  // The raw address is long and says nothing: it is copied, never printed.
  expect(screen.queryByText(/client_id/)).not.toBeInTheDocument();
  // "Open" is a real anchor to the system browser (not window.open / in-app).
  expect(openLink().tagName).toBe('A');
  expect(openLink()).toHaveAttribute('href', 'https://oidc.us-east-1.amazonaws.com/authorize?client_id=abc');
  expect(openLink()).toHaveAttribute('target', '_blank');
  expect(btn('Copy link')).toBeInTheDocument();
  expect(btn('Next')).toBeInTheDocument();
  expect(screen.queryByLabelText('Page address')).not.toBeInTheDocument();
});

test('a site it does not know shows the host only', () => {
  useAuth.setState({ requests: [{ id: 'a1', url: 'https://example.com/oauth', status: 'pending' } as any] });
  render(<AuthBanner />);
  expect(screen.getByText('Sign in to continue')).toBeInTheDocument();
  expect(screen.getByTestId('auth-banner-host')).toHaveTextContent('example.com');
});

test('names the thread when another one is on screen, and always for a screen reader', () => {
  useAuth.setState({ requests: [{ id: 'a1', url: 'https://github.com/login/device', status: 'pending', terminalId: 't1' } as any] });
  useTabs.setState({ byProject: { proj1: [{ id: 't1', label: 'Fix login bug' } as any] } });
  render(<AuthBanner />);
  expect(screen.getByText(/Fix login bug/)).toBeInTheDocument();
  expect(screen.getByRole('region', { name: 'Sign in to GitHub — Fix login bug' })).toBeInTheDocument();
  act(() => useViewing.setState({ id: 't1' }));
  expect(screen.queryByText(/Fix login bug/)).not.toBeInTheDocument();
  expect(screen.getByRole('region', { name: 'Sign in to GitHub — Fix login bug' })).toBeInTheDocument();
});

test('a terminalId that does not resolve to a known terminal shows no thread name', () => {
  useAuth.setState({ requests: [{ id: 'a1', url: 'https://example.com/oauth', status: 'pending', terminalId: 'unknown' } as any] });
  render(<AuthBanner />);
  expect(screen.getByRole('region', { name: 'Sign in to continue' })).toBeInTheDocument();
});

test('a shim-relayed URL with no sign-in signal reads as a plain link, with no paste step', () => {
  useAuth.setState({ requests: [{ id: 'a1', url: 'https://claude.ai/code/artifact/abc?via=auto_preview', source: 'system-opener', status: 'pending' } as any] });
  render(<AuthBanner />);
  expect(screen.getByText('Link to open')).toBeInTheDocument();
  expect(screen.queryByText(/Sign in/)).not.toBeInTheDocument();
  // No OAuth callback exists for a plain link, so there is nothing to go on to.
  expect(screen.queryByRole('button', { name: 'Next' })).not.toBeInTheDocument();
  expect(btn('Copy link')).toBeInTheDocument();
  expect(openLink()).toHaveAttribute('href', 'https://claude.ai/code/artifact/abc?via=auto_preview');
});

test('a terminal-output request is always a sign-in, whatever the URL looks like', () => {
  useAuth.setState({ requests: [{ id: 'a1', url: 'https://example.com/whatever', source: 'terminal-output', status: 'pending' } as any] });
  render(<AuthBanner />);
  expect(screen.getByText('Sign in to continue')).toBeInTheDocument();
  toPaste();
  expect(field()).toBeInTheDocument();
});

test('a plain link still shows the agent label', () => {
  useAuth.setState({ requests: [{ id: 'a1', url: 'https://claude.ai/code/artifact/abc', source: 'system-opener', status: 'pending', terminalId: 't1' } as any] });
  useTabs.setState({ byProject: { proj1: [{ id: 't1', label: 'Gold intake form' } as any] } });
  render(<AuthBanner />);
  expect(screen.getByRole('region', { name: 'Link to open — Gold intake form' })).toBeInTheDocument();
});

test('one Dismiss clears the whole queue, not just the top request', async () => {
  useAuth.setState({ requests: [
    { id: 'a', url: 'https://id.example.com/oauth/authorize?x=1', source: 'browser-env', terminalId: null, cwd: null, status: 'pending', error: null, createdAt: '', updatedAt: '' },
    { id: 'b', url: 'https://id.example.com/oauth/authorize?x=2', source: 'browser-env', terminalId: null, cwd: null, status: 'pending', error: null, createdAt: '', updatedAt: '' },
    { id: 'c', url: 'https://id.example.com/oauth/authorize?x=3', source: 'browser-env', terminalId: null, cwd: null, status: 'pending', error: null, createdAt: '', updatedAt: '' },
  ] } as never);
  render(<AuthBanner />);

  // The count tells you a burst is queued rather than leaving you to discover it by tapping.
  expect(screen.getByText('1 of 3')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss all' }));
  await waitFor(() => expect(dismissAllAuth).toHaveBeenCalledTimes(1));
});

test('a single request still reads as a plain Dismiss', () => {
  useAuth.setState({ requests: [
    { id: 'a', url: 'https://id.example.com/oauth/authorize?x=1', source: 'browser-env', terminalId: null, cwd: null, status: 'pending', error: null, createdAt: '', updatedAt: '' },
  ] } as never);
  render(<AuthBanner />);
  expect(screen.queryByText(/1 of/)).not.toBeInTheDocument();
  // One link on screen dismisses that link only: the bulk call would also clear a link
  // that reached the server after the user last looked.
  completeAuth.mockReset().mockResolvedValue({});
  dismissAllAuth.mockReset();
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
  expect(completeAuth).toHaveBeenCalledWith('a');
  expect(dismissAllAuth).not.toHaveBeenCalled();
});

test('pasting a callback URL forwards it at once, with no Continue tap', async () => {
  forwardAuthCallback.mockReset().mockResolvedValue({});
  useAuth.setState({ requests: [{ id: 'a1', url: 'https://example.com/oauth', status: 'pending' } as any] });
  render(<AuthBanner />);
  toPaste();
  pasteInField(' localhost:39461/oauth/callback?code=x ');
  await waitFor(() => expect(forwardAuthCallback).toHaveBeenCalledWith('a1', 'http://localhost:39461/oauth/callback?code=x'));
});

test('a failed forward shows why and keeps the pasted URL for a retry', async () => {
  forwardAuthCallback.mockReset().mockRejectedValue(new Error('POST /api/auth-requests/a1/callback failed: 400 — That sign-in is no longer waiting'));
  useAuth.setState({ requests: [{ id: 'a1', url: 'https://example.com/oauth', status: 'pending' } as any] });
  render(<AuthBanner />);
  toPaste();
  const input = field();
  fireEvent.change(input, { target: { value: 'localhost:1/cb?code=x' } });
  fireEvent.click(btn('Continue'));
  expect(await screen.findByText(/That sign-in is no longer waiting/)).toBeInTheDocument();
  expect(input.value).toBe('localhost:1/cb?code=x');
});

// ---- Phone layout (iPhone 17e PWA, 390pt) -------------------------------------------------
// The banner used to sit at top:48 and ignore the notch, so it covered the mobile header
// (calc(50px + env(safe-area-inset-top))) and its nav, with Dismiss unreachable.
const awsReq = { id: 'a1', url: 'https://device.sso.us-east-1.amazonaws.com/?user_code=ABCD-EFGH', source: 'terminal-output', status: 'pending', terminalId: 't1' } as any;
const bannerEl = () => screen.getByTestId('auth-banner');
let prevWidth = 0;
const setWidth = (w: number) => { Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: w }); };

describe('on a phone', () => {
  beforeEach(() => { prevWidth = window.innerWidth; setWidth(390); dismissAllAuth.mockReset().mockResolvedValue({ completed: 1 }); });
  afterEach(() => setWidth(prevWidth));

  test('sits below the mobile header, never over it', () => {
    useAuth.setState({ requests: [awsReq] });
    render(<AuthBanner />);
    const top = bannerEl().style.top;
    // jsdom folds calc(50px + … + 6px) to 56px: header height plus a 6px gap, under the notch.
    expect(top).toContain('env(safe-area-inset-top)');
    expect(top).toMatch(/5[0-9]px|6[0-9]px/);
    expect(top).not.toBe('48px');
    // Full width minus a gutter, not a centred 560pt box.
    expect(bannerEl().style.left).toBe('8px');
    expect(bannerEl().style.right).toBe('8px');
  });

  test('keeps room for the tab bar: the card is height-capped and its body scrolls', () => {
    useAuth.setState({ requests: [awsReq] });
    render(<AuthBanner />);
    expect(bannerEl().style.maxHeight).toContain('dvh');
    expect(screen.getByTestId('auth-banner-body').style.overflowY).toBe('auto');
    // Dismiss lives in the header row, outside the scrolling body.
    expect(screen.getByTestId('auth-banner-body')).not.toContainElement(screen.getByRole('button', { name: 'Dismiss' }));
  });

  test('Dismiss and Minimize are at least 44pt tall', () => {
    useAuth.setState({ requests: [awsReq] });
    render(<AuthBanner />);
    for (const name of ['Dismiss', 'Minimize']) {
      expect(parseInt(screen.getByRole('button', { name }).style.minHeight, 10)).toBeGreaterThanOrEqual(44);
    }
  });

  test('a long host cannot push past the card, and neither can the paste row', () => {
    useAuth.setState({ requests: [{ ...awsReq, url: `https://${'x'.repeat(60)}.example.com/login` }] });
    render(<AuthBanner />);
    expect(bannerEl().style.boxSizing).toBe('border-box');
    expect(bannerEl().style.overflowX).toBe('hidden');
    // Cut at its start: the end of a host says whose page it is.
    const host = screen.getByTestId('auth-banner-host');
    expect(host.style.textOverflow).toBe('ellipsis');
    expect(host.style.direction).toBe('rtl');
    toPaste();
    const input = field();
    expect(parseInt(input.style.minWidth, 10)).toBe(0);
    // 16px stops iOS zooming the page when the field is focused.
    expect(input.style.fontSize).toBe('max(16px, var(--fs-16))');
  });
});

describe('minimize', () => {
  test('collapses to a pill that keeps the pending sign-in visible, and expands again', () => {
    useAuth.setState({ requests: [awsReq] });
    useTabs.setState({ byProject: { p: [{ id: 't1', label: 'Overseer' } as any] } });
    render(<AuthBanner />);
    fireEvent.click(screen.getByRole('button', { name: 'Minimize' }));
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Copy link' })).not.toBeInTheDocument();
    fireEvent.click(btn('Sign in to AWS — Overseer'));
    expect(openLink()).toBeInTheDocument();
  });

  test('opens again on the step it was on', () => {
    useAuth.setState({ requests: [awsReq] });
    render(<AuthBanner />);
    toPaste();
    fireEvent.click(btn('Minimize'));
    expect(screen.queryByLabelText('Page address')).not.toBeInTheDocument();
    fireEvent.click(btn('Sign in to AWS'));
    expect(field()).toBeInTheDocument();
  });

  test('the pill still offers Dismiss, for that one link', async () => {
    dismissAllAuth.mockReset().mockResolvedValue({ completed: 1 });
    completeAuth.mockReset().mockResolvedValue({});
    useAuth.setState({ requests: [awsReq] });
    render(<AuthBanner />);
    fireEvent.click(screen.getByRole('button', { name: 'Minimize' }));
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    await waitFor(() => expect(completeAuth).toHaveBeenCalledWith('a1'));
    expect(dismissAllAuth).not.toHaveBeenCalled();
  });

  test('a different request re-opens the banner', () => {
    useAuth.setState({ requests: [awsReq] });
    render(<AuthBanner />);
    fireEvent.click(screen.getByRole('button', { name: 'Minimize' }));
    act(() => { useAuth.setState({ requests: [{ ...awsReq, id: 'a2' }] }); });
    expect(openLink()).toBeInTheDocument();
  });
});

describe('Dismiss failure', () => {
  test('the error belongs to the request it failed for, not the next one', async () => {
    completeAuth.mockReset().mockRejectedValue(new Error('boom'));
    useAuth.setState({ requests: [awsReq] });
    render(<AuthBanner />);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('boom');
    act(() => { useAuth.setState({ requests: [{ ...awsReq, id: 'a2' }] }); });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  test('a plain-link pill is not announced as a sign-in', () => {
    useAuth.setState({ requests: [{ id: 'l1', url: 'https://claude.ai/code/artifact/abc', source: 'system-opener', status: 'pending' } as any] });
    render(<AuthBanner />);
    fireEvent.click(screen.getByRole('button', { name: 'Minimize' }));
    expect(screen.getByRole('button', { name: /Link to open/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Sign in/ })).not.toBeInTheDocument();
  });

  test('shows the server error instead of dropping it', async () => {
    completeAuth.mockReset().mockRejectedValue(new Error('POST /api/auth-requests/a1/complete failed: 500 — database is locked'));
    useAuth.setState({ requests: [awsReq] });
    render(<AuthBanner />);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/database is locked/);
    expect(screen.getByRole('button', { name: 'Dismiss' })).not.toBeDisabled(); // retryable
  });

  test('a failure from the minimized pill expands the banner so the error is seen', async () => {
    completeAuth.mockReset().mockRejectedValue(new Error('network down'));
    useAuth.setState({ requests: [awsReq] });
    render(<AuthBanner />);
    fireEvent.click(screen.getByRole('button', { name: 'Minimize' }));
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/network down/);
    expect(screen.getByRole('button', { name: 'Minimize' })).toBeInTheDocument();
  });
});

test('desktop keeps the centred overlay at top 48, in one row', () => {
  const prev = window.innerWidth; setWidth(1280);
  useAuth.setState({ requests: [awsReq] });
  render(<AuthBanner />);
  expect(bannerEl().style.top).toBe('48px');
  expect(bannerEl().style.left).toBe('50%');
  expect(bannerEl().style.width).toBe('620px');
  // Everything sits in the header row; the body under it is for an error only.
  expect(screen.getByTestId('auth-banner-body')).toBeEmptyDOMElement();
  setWidth(prev);
});

// ---- Several links at once ------------------------------------------------------------------
// The card used to show only the first pending link. Opening it put it back on top (the store
// moves an updated request to the front), so the others could only be reached by Dismiss all.
describe('several links at once', () => {
  const link = (id: string, n: number, extra: Record<string, unknown> = {}) => ({
    id, url: `https://docs.example.com/page-${id}`, source: 'system-opener', terminalId: null, cwd: null,
    status: 'pending', error: null, createdAt: `2026-12-01T10:00:0${n}.000Z`, updatedAt: `2026-12-01T10:00:0${n}.000Z`, ...extra,
  });
  const openHref = () => openLink().getAttribute('href');
  // The store keeps the newest first, like the server list.
  const three = () => [link('c', 3), link('b', 2), link('a', 1)];

  beforeEach(() => {
    completeAuth.mockReset().mockResolvedValue({});
    markAuthOpened.mockReset().mockResolvedValue({});
    dismissAllAuth.mockReset().mockResolvedValue({ completed: 3 });
  });

  test('steps through every link in arrival order with Previous and Next', () => {
    useAuth.setState({ requests: three() } as never);
    render(<AuthBanner />);
    expect(screen.getByText('1 of 3')).toBeInTheDocument();
    expect(openHref()).toBe('https://docs.example.com/page-a');
    expect(screen.getByRole('button', { name: 'Previous link' })).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: 'Next link' }));
    expect(screen.getByText('2 of 3')).toBeInTheDocument();
    expect(openHref()).toBe('https://docs.example.com/page-b');

    fireEvent.click(screen.getByRole('button', { name: 'Next link' }));
    expect(screen.getByText('3 of 3')).toBeInTheDocument();
    expect(openHref()).toBe('https://docs.example.com/page-c');
    expect(screen.getByRole('button', { name: 'Next link' })).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: 'Previous link' }));
    expect(openHref()).toBe('https://docs.example.com/page-b');
  });

  test('a single link shows no pager', () => {
    useAuth.setState({ requests: [link('a', 1)] } as never);
    render(<AuthBanner />);
    expect(screen.queryByRole('button', { name: 'Next link' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Previous link' })).not.toBeInTheDocument();
  });

  test('opening a link keeps it in place and leaves the others reachable', () => {
    useAuth.setState({ requests: three() } as never);
    render(<AuthBanner />);
    fireEvent.click(screen.getByRole('button', { name: 'Next link' }));
    fireEvent.click(openLink());
    expect(markAuthOpened).toHaveBeenCalledWith('b');
    // The server answers with auth:updated; the store moves 'b' to the front of its list.
    act(() => { useAuth.getState().applyEvent({ type: 'auth:updated', request: link('b', 2, { status: 'opened' }) } as never); });
    expect(screen.getByText('2 of 3')).toBeInTheDocument();
    expect(openHref()).toBe('https://docs.example.com/page-b');
    expect(screen.getByText('Opened')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Next link' }));
    expect(openHref()).toBe('https://docs.example.com/page-c');
    expect(screen.queryByText('Opened')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Previous link' }));
    fireEvent.click(screen.getByRole('button', { name: 'Previous link' }));
    expect(openHref()).toBe('https://docs.example.com/page-a');
  });

  test('Dismiss on one link clears only that link and shows the next one', async () => {
    useAuth.setState({ requests: three() } as never);
    render(<AuthBanner />);
    fireEvent.click(screen.getByRole('button', { name: 'Next link' }));
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss this link' }));
    await waitFor(() => expect(completeAuth).toHaveBeenCalledWith('b'));
    expect(dismissAllAuth).not.toHaveBeenCalled();
    act(() => { useAuth.getState().applyEvent({ type: 'auth:updated', request: link('b', 2, { status: 'completed' }) } as never); });
    expect(screen.getByText('2 of 2')).toBeInTheDocument();
    expect(openHref()).toBe('https://docs.example.com/page-c');
    // Dismiss all is still there for the rest.
    expect(screen.getByRole('button', { name: 'Dismiss all' })).toBeInTheDocument();
  });

  test('dismissing the last link in the list steps back to the one before it', async () => {
    useAuth.setState({ requests: three() } as never);
    render(<AuthBanner />);
    fireEvent.click(screen.getByRole('button', { name: 'Next link' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next link' }));
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss this link' }));
    await waitFor(() => expect(completeAuth).toHaveBeenCalledWith('c'));
    act(() => { useAuth.getState().applyEvent({ type: 'auth:updated', request: link('c', 3, { status: 'completed' }) } as never); });
    expect(screen.getByText('2 of 2')).toBeInTheDocument();
    expect(openHref()).toBe('https://docs.example.com/page-b');
  });

  test('a failed single dismiss shows why on that link only', async () => {
    completeAuth.mockReset().mockRejectedValue(new Error('POST /api/auth-requests/a/complete failed: 404 — Auth request not found'));
    useAuth.setState({ requests: three() } as never);
    render(<AuthBanner />);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss this link' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Auth request not found');
    fireEvent.click(screen.getByRole('button', { name: 'Next link' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  test('each link names the thread it came from', () => {
    useAuth.setState({ requests: [link('b', 2, { terminalId: 't2' }), link('a', 1, { terminalId: 't1' })] } as never);
    useTabs.setState({ byProject: { p: [{ id: 't1', label: 'Docs thread' } as any, { id: 't2', label: 'Preview thread' } as any] } });
    render(<AuthBanner />);
    expect(screen.getByRole('region', { name: 'Link to open — Docs thread' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Next link' }));
    expect(screen.getByRole('region', { name: 'Link to open — Preview thread' })).toBeInTheDocument();
  });

  test('a callback paste goes to the sign-in on screen, and the field is fresh for the next one', async () => {
    forwardAuthCallback.mockReset().mockResolvedValue({});
    const signIn = (id: string, n: number) => link(id, n, { url: `https://id.example.com/oauth/authorize?s=${id}`, source: 'browser-env' });
    useAuth.setState({ requests: [signIn('b', 2), signIn('a', 1)] } as never);
    render(<AuthBanner />);
    toPaste();
    fireEvent.change(field(), { target: { value: 'localhost:1/cb?code=a' } });
    fireEvent.click(screen.getByRole('button', { name: 'Next link' }));
    // The next link starts on its own first step.
    expect(openHref()).toBe('https://id.example.com/oauth/authorize?s=b');
    toPaste();
    expect(field().value).toBe('');
    pasteInField('localhost:2/cb?code=b');
    await waitFor(() => expect(forwardAuthCallback).toHaveBeenCalledWith('b', 'http://localhost:2/cb?code=b'));
  });

  test('a minimized card stays minimized when a link it already counted is opened', () => {
    useAuth.setState({ requests: three() } as never);
    render(<AuthBanner />);
    fireEvent.click(screen.getByRole('button', { name: 'Minimize' }));
    act(() => { useAuth.getState().applyEvent({ type: 'auth:updated', request: link('a', 1, { status: 'opened' }) } as never); });
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    // A new link re-opens the card.
    act(() => { useAuth.getState().applyEvent({ type: 'auth:request', request: link('d', 4) } as never); });
    // ...on the new link, not on the one that was on screen before the minimize.
    expect(openHref()).toBe('https://docs.example.com/page-d');
    expect(screen.getByText('4 of 4')).toBeInTheDocument();
  });

  test('after a fallback, a new arrival does not move the card off the link on screen', async () => {
    useAuth.setState({ requests: three() } as never);
    render(<AuthBanner />);
    fireEvent.click(screen.getByRole('button', { name: 'Next link' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next link' }));
    act(() => { useAuth.getState().applyEvent({ type: 'auth:updated', request: link('c', 3, { status: 'completed' }) } as never); });
    expect(openHref()).toBe('https://docs.example.com/page-b');
    act(() => { useAuth.getState().applyEvent({ type: 'auth:request', request: link('d', 4) } as never); });
    expect(openHref()).toBe('https://docs.example.com/page-b');
    expect(screen.getByText('2 of 3')).toBeInTheDocument();
  });

  test('a link leaving ahead of the one on screen does not make Dismiss skip a link', () => {
    useAuth.setState({ requests: [link('e', 5), link('d', 4), ...three()] } as never);
    render(<AuthBanner />);
    fireEvent.click(screen.getByRole('button', { name: 'Next link' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next link' }));
    expect(openHref()).toBe('https://docs.example.com/page-c');
    // 'a' is replaced (a CLI restarted its sign-in), so 'c' moves up to 2 of 4.
    act(() => { useAuth.getState().applyEvent({ type: 'auth:updated', request: link('a', 1, { status: 'completed' }) } as never); });
    expect(screen.getByText('2 of 4')).toBeInTheDocument();
    act(() => { useAuth.getState().applyEvent({ type: 'auth:updated', request: link('c', 3, { status: 'completed' }) } as never); });
    expect(openHref()).toBe('https://docs.example.com/page-d');
  });

  test('a new burst after the list emptied starts on 1 of N', () => {
    useAuth.setState({ requests: three() } as never);
    render(<AuthBanner />);
    fireEvent.click(screen.getByRole('button', { name: 'Next link' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next link' }));
    act(() => { useAuth.setState({ requests: [] }); });
    act(() => { useAuth.getState().applyEvent({ type: 'auth:request', request: link('x', 6) } as never); });
    act(() => { useAuth.getState().applyEvent({ type: 'auth:request', request: link('y', 7) } as never); });
    act(() => { useAuth.getState().applyEvent({ type: 'auth:request', request: link('z', 8) } as never); });
    expect(screen.getByText('1 of 3')).toBeInTheDocument();
    expect(openHref()).toBe('https://docs.example.com/page-x');
  });

  test('a failed Dismiss all shows on every link it was about', async () => {
    dismissAllAuth.mockReset().mockRejectedValue(new Error('POST /api/auth-requests/complete-all failed: 500 — database is locked'));
    useAuth.setState({ requests: three() } as never);
    render(<AuthBanner />);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss all' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('database is locked');
    fireEvent.click(screen.getByRole('button', { name: 'Next link' }));
    expect(screen.getByRole('alert')).toHaveTextContent('database is locked');
  });

  test('a typed callback, its error and a running send survive a minimize', async () => {
    let fail: (e: Error) => void = () => {};
    forwardAuthCallback.mockReset().mockImplementation(() => new Promise((_, rej) => { fail = rej; }));
    const signIn = link('a', 1, { url: 'https://id.example.com/oauth/authorize?s=a', source: 'browser-env' });
    useAuth.setState({ requests: [signIn] } as never);
    render(<AuthBanner />);
    toPaste();
    fireEvent.change(field(), { target: { value: 'localhost:1/cb?code=a' } });
    fireEvent.click(btn('Continue'));
    fireEvent.click(screen.getByRole('button', { name: 'Minimize' }));
    fireEvent.click(btn('Sign in to continue'));
    expect(btn('Sending')).toBeDisabled();
    await act(async () => { fail(new Error('POST /api/auth-requests/a/callback failed: 400 — no longer waiting')); });
    expect(await screen.findByRole('alert')).toHaveTextContent('no longer waiting');
    fireEvent.click(screen.getByRole('button', { name: 'Minimize' }));
    fireEvent.click(btn('Sign in to continue'));
    expect(field().value).toBe('localhost:1/cb?code=a');
    expect(screen.getByRole('alert')).toHaveTextContent('no longer waiting');
  });

  test('a forward that fails after paging away still shows its error on its link', async () => {
    let fail: (e: Error) => void = () => {};
    forwardAuthCallback.mockReset().mockImplementation(() => new Promise((_, rej) => { fail = rej; }));
    const signIn = (id: string, n: number) => link(id, n, { url: `https://id.example.com/oauth/authorize?s=${id}`, source: 'browser-env' });
    useAuth.setState({ requests: [signIn('b', 2), signIn('a', 1)] } as never);
    render(<AuthBanner />);
    toPaste();
    pasteInField('localhost:1/cb?code=a');
    fireEvent.click(screen.getByRole('button', { name: 'Next link' }));
    await act(async () => { fail(new Error('boom')); });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Previous link' }));
    expect(screen.getByRole('alert')).toHaveTextContent('boom');
  });

  test('Opened shows on a single link too', () => {
    useAuth.setState({ requests: [link('a', 1, { status: 'opened' })] } as never);
    render(<AuthBanner />);
    expect(screen.getByText('Opened')).toBeInTheDocument();
  });

  test('keyboard focus stays in the pager at either end, and the count is announced', () => {
    useAuth.setState({ requests: [link('b', 2), link('a', 1)] } as never);
    render(<AuthBanner />);
    const next = screen.getByRole('button', { name: 'Next link' });
    const prev = screen.getByRole('button', { name: 'Previous link' });
    next.focus();
    fireEvent.click(next);
    expect(document.activeElement).toBe(prev);
    fireEvent.click(prev);
    expect(document.activeElement).toBe(next);
    expect(screen.getByText('1 of 2')).toHaveAttribute('aria-live', 'polite');
  });

  test('when the sign-in on screen leaves, the next one does not inherit the focused paste field', () => {
    const signIn = (id: string, n: number) => link(id, n, { url: `https://id.example.com/oauth/authorize?s=${id}`, source: 'browser-env' });
    useAuth.setState({ requests: [signIn('b', 2), signIn('a', 1)] } as never);
    render(<AuthBanner />);
    fireEvent.click(btn('Next link'));
    toPaste();
    fireEvent.click(btn('Previous link'));
    toPaste();
    field().focus();
    act(() => { useAuth.getState().applyEvent({ type: 'auth:updated', request: { ...signIn('a', 1), status: 'completed' } } as never); });
    // 'b' is on its paste step too, with a field of its own.
    expect(field()).toBeInTheDocument();
    expect(document.activeElement).not.toBe(field());
  });

  test('dismissing one of two links keeps keyboard focus on Dismiss for the one left', async () => {
    useAuth.setState({ requests: [link('b', 2), link('a', 1)] } as never);
    render(<AuthBanner />);
    const x = btn('Dismiss this link');
    x.focus();
    fireEvent.click(x);
    await waitFor(() => expect(completeAuth).toHaveBeenCalledWith('a'));
    act(() => { useAuth.getState().applyEvent({ type: 'auth:updated', request: link('a', 1, { status: 'completed' }) } as never); });
    expect(screen.queryByRole('button', { name: 'Dismiss this link' })).not.toBeInTheDocument();
    expect(document.activeElement).toBe(btn('Dismiss'));
  });

  test('the next link starts at the top of the body', () => {
    useAuth.setState({ requests: three() } as never);
    render(<AuthBanner />);
    const body = screen.getByTestId('auth-banner-body');
    body.scrollTop = 200;
    fireEvent.click(screen.getByRole('button', { name: 'Next link' }));
    expect(screen.getByTestId('auth-banner-body').scrollTop).toBe(0);
  });

  test('a sign-in replaced by its thread (a CLI restart) shows the replacement, not another link', () => {
    const t1 = (id: string, n: number, extra: Record<string, unknown> = {}) =>
      link(id, n, { url: `https://id.example.com/oauth/authorize?s=${id}`, source: 'browser-env', terminalId: 't1', ...extra });
    useAuth.setState({ requests: [t1('x', 2), link('y', 1)] } as never);
    render(<AuthBanner />);
    fireEvent.click(screen.getByRole('button', { name: 'Next link' }));
    expect(openLink()).toHaveAttribute('href', 'https://id.example.com/oauth/authorize?s=x');
    // The server retires x, then sends x2 from the same thread.
    act(() => { useAuth.getState().applyEvent({ type: 'auth:updated', request: t1('x', 2, { status: 'completed', updatedAt: '2026-12-01T10:00:04.000Z' }) } as never); });
    act(() => { useAuth.getState().applyEvent({ type: 'auth:request', request: t1('x2', 3) } as never); });
    expect(openLink()).toHaveAttribute('href', 'https://id.example.com/oauth/authorize?s=x2');
    expect(screen.getByText('2 of 2')).toBeInTheDocument();
  });

  test('a docs link the same thread queued earlier is not taken for the replacement', () => {
    const t1 = (id: string, n: number, extra: Record<string, unknown> = {}) =>
      link(id, n, { url: `https://id.example.com/oauth/authorize?s=${id}`, source: 'browser-env', terminalId: 't1', ...extra });
    useAuth.setState({ requests: [link('d', 3, { terminalId: 't1' }), t1('x', 2), link('y', 1)] } as never);
    render(<AuthBanner />);
    fireEvent.click(screen.getByRole('button', { name: 'Next link' }));
    expect(openLink()).toHaveAttribute('href', 'https://id.example.com/oauth/authorize?s=x');
    act(() => { useAuth.getState().applyEvent({ type: 'auth:updated', request: t1('x', 2, { status: 'completed', updatedAt: '2026-12-01T10:00:04.000Z' }) } as never); });
    act(() => { useAuth.getState().applyEvent({ type: 'auth:request', request: t1('x2', 5) } as never); });
    expect(openLink()).toHaveAttribute('href', 'https://id.example.com/oauth/authorize?s=x2');
  });

  test('a failed per-link Dismiss does not move focus later when the link closes another way', async () => {
    completeAuth.mockReset().mockRejectedValue(new Error('boom'));
    useAuth.setState({ requests: three() } as never);
    render(<AuthBanner />);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss this link' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('boom');
    (document.activeElement as HTMLElement | null)?.blur();
    act(() => { useAuth.getState().applyEvent({ type: 'auth:updated', request: link('a', 1, { status: 'completed' }) } as never); });
    expect(document.activeElement).toBe(document.body);
  });

  describe('a burst from one thread, all to the same sign-in page', () => {
    const t1 = (id: string, n: number, extra: Record<string, unknown> = {}) =>
      link(id, n, { url: `https://id.example.com/oauth/authorize?s=${id}`, source: 'browser-env', terminalId: 't1', ...extra });
    const burst = () => [t1('c', 3), t1('b', 2), t1('a', 1)];
    const open = () => openLink().getAttribute('href');

    test('dismissing 2 of 3 shows the link that took its place', async () => {
      useAuth.setState({ requests: burst() } as never);
      render(<AuthBanner />);
      fireEvent.click(screen.getByRole('button', { name: 'Next link' }));
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss this link' }));
      await waitFor(() => expect(completeAuth).toHaveBeenCalledWith('b'));
      act(() => { useAuth.getState().applyEvent({ type: 'auth:updated', request: t1('b', 2, { status: 'completed', updatedAt: '2026-12-01T10:00:04.000Z' }) } as never); });
      expect(open()).toBe('https://id.example.com/oauth/authorize?s=c');
      expect(screen.getByText('2 of 2')).toBeInTheDocument();
    });

    test('dismissing 3 of 3 steps back to the one before it', async () => {
      useAuth.setState({ requests: burst() } as never);
      render(<AuthBanner />);
      fireEvent.click(screen.getByRole('button', { name: 'Next link' }));
      fireEvent.click(screen.getByRole('button', { name: 'Next link' }));
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss this link' }));
      await waitFor(() => expect(completeAuth).toHaveBeenCalledWith('c'));
      act(() => { useAuth.getState().applyEvent({ type: 'auth:updated', request: t1('c', 3, { status: 'completed', updatedAt: '2026-12-01T10:00:04.000Z' }) } as never); });
      expect(open()).toBe('https://id.example.com/oauth/authorize?s=b');
    });
  });

  describe('following a replacement, check round', () => {
    const t1 = (id: string, n: number, extra: Record<string, unknown> = {}) =>
      link(id, n, { url: `https://id.example.com/oauth/authorize?s=${id}`, source: 'browser-env', terminalId: 't1', ...extra });
    const open = () => openLink().getAttribute('href');

    test('a per-link Dismiss cancels a replacement still awaited for an earlier link', async () => {
      useAuth.setState({ requests: [link('c', 3), link('b', 2), t1('a', 1)] } as never);
      render(<AuthBanner />);
      // 'a' is retired by the server while on screen, so the window waits for its replacement.
      act(() => { useAuth.getState().applyEvent({ type: 'auth:updated', request: t1('a', 1, { status: 'completed', updatedAt: '2026-12-01T10:00:04.000Z' }) } as never); });
      expect(open()).toBe('https://docs.example.com/page-b');
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss this link' }));
      await waitFor(() => expect(completeAuth).toHaveBeenCalledWith('b'));
      act(() => { useAuth.getState().applyEvent({ type: 'auth:updated', request: link('b', 2, { status: 'completed' }) } as never); });
      expect(open()).toBe('https://docs.example.com/page-c');
      act(() => { useAuth.getState().applyEvent({ type: 'auth:request', request: t1('a2', 5) } as never); });
      expect(open()).toBe('https://docs.example.com/page-c');
    });

    test('a sign-in restarted while its callback is still being sent is followed', () => {
      forwardAuthCallback.mockReset().mockImplementation(() => new Promise(() => {}));
      useAuth.setState({ requests: [t1('a', 2), link('d', 1, { terminalId: 't1' })] } as never);
      render(<AuthBanner />);
      fireEvent.click(screen.getByRole('button', { name: 'Next link' }));
      toPaste();
      pasteInField('localhost:1/cb?code=a');
      expect(forwardAuthCallback).toHaveBeenCalledWith('a', 'http://localhost:1/cb?code=a');
      act(() => { useAuth.getState().applyEvent({ type: 'auth:updated', request: t1('a', 2, { status: 'completed', updatedAt: '2026-12-01T10:00:04.000Z' }) } as never); });
      act(() => { useAuth.getState().applyEvent({ type: 'auth:request', request: t1('a2', 5) } as never); });
      expect(open()).toBe('https://id.example.com/oauth/authorize?s=a2');
    });

    test('a retry soon after a forwarded callback is followed (the token exchange failed)', () => {
      useAuth.setState({ requests: [t1('a', 2), link('d', 1)] } as never);
      render(<AuthBanner />);
      fireEvent.click(screen.getByRole('button', { name: 'Next link' }));
      act(() => { useAuth.getState().applyEvent({ type: 'auth:updated', request: t1('a', 2, { status: 'callback_forwarded', updatedAt: '2026-12-01T10:00:04.000Z' }) } as never); });
      act(() => { useAuth.getState().applyEvent({ type: 'auth:request', request: t1('a2', 5) } as never); });
      expect(open()).toBe('https://id.example.com/oauth/authorize?s=a2');
    });

    test('a link the user dismissed here is never followed, even by a newer one soon after', async () => {
      useAuth.setState({ requests: [t1('x', 2), link('d', 1)] } as never);
      render(<AuthBanner />);
      fireEvent.click(screen.getByRole('button', { name: 'Next link' }));
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss this link' }));
      await waitFor(() => expect(completeAuth).toHaveBeenCalledWith('x'));
      act(() => { useAuth.getState().applyEvent({ type: 'auth:updated', request: t1('x', 2, { status: 'completed', updatedAt: '2026-12-01T10:00:04.000Z' }) } as never); });
      act(() => { useAuth.getState().applyEvent({ type: 'auth:request', request: t1('x2', 5) } as never); });
      expect(open()).toBe('https://docs.example.com/page-d');
    });

    test('after Dismiss all, the next burst opens on 1 of N even if a replacement lands', async () => {
      dismissAllAuth.mockReset().mockResolvedValue({ completed: 2 });
      useAuth.setState({ requests: [t1('x', 2), link('d', 1)] } as never);
      render(<AuthBanner />);
      fireEvent.click(screen.getByRole('button', { name: 'Next link' }));
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss all' }));
      await waitFor(() => expect(dismissAllAuth).toHaveBeenCalledTimes(1));
      act(() => { useAuth.setState({ requests: [t1('x', 2, { status: 'completed', updatedAt: '2026-12-01T10:00:04.000Z' }), link('d', 1, { status: 'completed' })] } as never); });
      act(() => { useAuth.getState().applyEvent({ type: 'auth:request', request: link('e', 5, { terminalId: 't1' }) } as never); });
      act(() => { useAuth.getState().applyEvent({ type: 'auth:request', request: t1('x2', 6) } as never); });
      expect(screen.getByText('1 of 2')).toBeInTheDocument();
      expect(open()).toBe('https://docs.example.com/page-e');
    });

    test('a dismiss mark ends when its link has left', async () => {
      useAuth.setState({ requests: [link('c', 3), t1('a', 1)] } as never);
      render(<AuthBanner />);
      fireEvent.click(screen.getByRole('button', { name: 'Dismiss this link' }));
      await waitFor(() => expect(completeAuth).toHaveBeenCalledWith('a'));
      act(() => { useAuth.getState().applyEvent({ type: 'auth:updated', request: t1('a', 1, { status: 'completed' }) } as never); });
      // A late 'opened' update brings 'a' back; the user goes to it, and then its CLI restarts.
      act(() => { useAuth.getState().applyEvent({ type: 'auth:updated', request: t1('a', 1, { status: 'opened' }) } as never); });
      fireEvent.click(screen.getByRole('button', { name: 'Previous link' }));
      fireEvent.click(btn('Back')); // An opened sign-in starts past its link.
      expect(open()).toBe('https://id.example.com/oauth/authorize?s=a');
      act(() => { useAuth.getState().applyEvent({ type: 'auth:updated', request: t1('a', 1, { status: 'completed', updatedAt: '2026-12-01T10:00:04.000Z' }) } as never); });
      act(() => { useAuth.getState().applyEvent({ type: 'auth:request', request: t1('a2', 5) } as never); });
      expect(open()).toBe('https://id.example.com/oauth/authorize?s=a2');
    });
  });

  test('a link from the same thread long after does not pull the user off the link they chose', () => {
    const t1 = (id: string, extra: Record<string, unknown>) =>
      link(id, 0, { url: `https://id.example.com/oauth/authorize?s=${id}`, source: 'browser-env', terminalId: 't1', ...extra });
    useAuth.setState({ requests: [t1('x', { createdAt: '2026-12-01T10:00:02.000Z' }), link('y', 1)] } as never);
    render(<AuthBanner />);
    fireEvent.click(screen.getByRole('button', { name: 'Next link' }));
    act(() => { useAuth.getState().applyEvent({ type: 'auth:updated', request: t1('x', { createdAt: '2026-12-01T10:00:02.000Z', status: 'completed', updatedAt: '2026-12-01T10:00:03.000Z' }) } as never); });
    act(() => { useAuth.getState().applyEvent({ type: 'auth:request', request: t1('x3', { createdAt: '2026-12-01T10:05:00.000Z' }) } as never); });
    expect(openLink()).toHaveAttribute('href', 'https://docs.example.com/page-y');
  });

  test('the per-link Dismiss keeps keyboard focus when the next link slides in', async () => {
    useAuth.setState({ requests: three() } as never);
    render(<AuthBanner />);
    const x = btn('Dismiss this link');
    x.focus();
    fireEvent.click(x);
    await waitFor(() => expect(completeAuth).toHaveBeenCalledWith('a'));
    act(() => { useAuth.getState().applyEvent({ type: 'auth:updated', request: link('a', 1, { status: 'completed' }) } as never); });
    expect(openHref()).toBe('https://docs.example.com/page-b');
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Dismiss this link' }));
  });
});

// ---- The steps of B2 --------------------------------------------------------------------------
const setClipboard = (c: unknown) => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: c });

describe('copy, open, next, paste', () => {
  const url = 'https://oidc.us-east-1.amazonaws.com/authorize?client_id=abc&state=xyz';
  const signIn = { id: 'a1', url, source: 'browser-env', status: 'pending', terminalId: 't1', createdAt: '2026-12-01T10:00:01.000Z', updatedAt: '' } as any;
  const writeText = vi.fn();
  const readText = vi.fn();
  let width = 0;
  beforeEach(() => {
    width = window.innerWidth; setWidth(390);
    writeText.mockReset().mockResolvedValue(undefined);
    readText.mockReset();
    setClipboard({ writeText, readText });
    forwardAuthCallback.mockReset().mockResolvedValue({});
    completeAuth.mockReset().mockResolvedValue({});
    markAuthOpened.mockReset().mockResolvedValue({});
    useAuth.setState({ requests: [signIn] });
  });
  afterEach(() => { vi.useRealTimers(); setWidth(width); setClipboard(undefined); setHostContextForTest({}); useSettings.setState({ textScale: 1 }); });

  test('Copy link copies the whole address, says so for a moment, and makes Next the main button', async () => {
    vi.useFakeTimers();
    render(<AuthBanner />);
    expect(btn('Next')).not.toHaveClass('ui-btn--primary');
    await act(async () => { fireEvent.click(btn('Copy link')); });
    expect(writeText).toHaveBeenCalledWith(url);
    expect(btn('Copied')).toBeInTheDocument();
    expect(btn('Next')).toHaveClass('ui-btn--primary');
    expect(openLink()).not.toHaveClass('ui-btn--primary');
    act(() => { vi.advanceTimersByTime(2100); });
    expect(btn('Copy link')).toBeInTheDocument();
    expect(btn('Next')).toHaveClass('ui-btn--primary');
    // A copy is not an open: the daemon is not told anything.
    expect(markAuthOpened).not.toHaveBeenCalled();
  });

  test('a copy the browser refuses says so', async () => {
    writeText.mockRejectedValue(new Error('denied'));
    document.execCommand = vi.fn(() => false) as never;
    render(<AuthBanner />);
    fireEvent.click(btn('Copy link'));
    expect(await screen.findByRole('alert')).toHaveTextContent('did not allow the copy');
    expect(screen.queryByRole('button', { name: 'Copied' })).not.toBeInTheDocument();
  });

  test('Next goes to the paste step and Back returns, with no call to the daemon', () => {
    render(<AuthBanner />);
    fireEvent.click(btn('Next'));
    expect(screen.getByText('Paste the page address')).toBeInTheDocument();
    expect(document.activeElement).toBe(btn('Paste'));
    fireEvent.click(btn('Back'));
    expect(screen.getByText('Sign in to AWS')).toBeInTheDocument();
    expect(openLink()).toHaveAttribute('href', url);
    expect(markAuthOpened).not.toHaveBeenCalled();
    expect(completeAuth).not.toHaveBeenCalled();
  });

  test('Open marks the link as opened and goes on to the paste step', async () => {
    render(<AuthBanner />);
    fireEvent.click(openLink());
    expect(markAuthOpened).toHaveBeenCalledWith('a1');
    // The anchor stays until the browser has followed it.
    expect(openLink()).toBeInTheDocument();
    expect(await screen.findByText('Paste the page address')).toBeInTheDocument();
  });

  test('a sign-in opened earlier starts on the paste step, and Back still shows its link', () => {
    useAuth.setState({ requests: [{ ...signIn, status: 'opened' }] });
    render(<AuthBanner />);
    expect(screen.getByText('Paste the page address')).toBeInTheDocument();
    fireEvent.click(btn('Back'));
    expect(openLink()).toBeInTheDocument();
  });

  test('Paste reads the clipboard, sends the address, and says that the sign-in is sent', async () => {
    readText.mockResolvedValue('localhost:39461/oauth/callback?code=x\n');
    render(<AuthBanner />);
    fireEvent.click(btn('Next'));
    fireEvent.click(btn('Paste'));
    await waitFor(() => expect(forwardAuthCallback).toHaveBeenCalledWith('a1', 'http://localhost:39461/oauth/callback?code=x'));
    expect(await screen.findByText('Sign-in sent')).toBeInTheDocument();
    act(() => { useAuth.setState({ requests: [] }); });
    expect(screen.getByRole('status')).toHaveTextContent('The thread continues');
    fireEvent.click(btn('Close'));
    expect(screen.queryByTestId('auth-banner')).not.toBeInTheDocument();
  });

  test('the sent message leaves by itself', async () => {
    vi.useFakeTimers();
    readText.mockResolvedValue('localhost:1/cb?code=x');
    render(<AuthBanner />);
    fireEvent.click(btn('Next'));
    await act(async () => { fireEvent.click(btn('Paste')); });
    act(() => { useAuth.setState({ requests: [] }); });
    expect(screen.getByText('Sign-in sent')).toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(3100); });
    expect(screen.queryByTestId('auth-banner')).not.toBeInTheDocument();
  });

  test('the sent message never hides another sign-in', async () => {
    readText.mockResolvedValue('localhost:1/cb?code=x');
    useAuth.setState({ requests: [{ ...signIn, id: 'b1', url: 'https://github.com/login/device', createdAt: '2026-12-01T10:00:02.000Z' }, signIn] });
    render(<AuthBanner />);
    fireEvent.click(btn('Next'));
    fireEvent.click(btn('Paste'));
    await waitFor(() => expect(forwardAuthCallback).toHaveBeenCalled());
    act(() => { useAuth.getState().applyEvent({ type: 'auth:updated', request: { ...signIn, status: 'callback_forwarded' } } as never); });
    expect(screen.getByText('Sign in to GitHub')).toBeInTheDocument();
    expect(screen.queryByText('Sign-in sent')).not.toBeInTheDocument();
  });

  test('a clipboard with something else is not sent, and is not shown', async () => {
    readText.mockResolvedValue('hunter2-my-password');
    render(<AuthBanner />);
    fireEvent.click(btn('Next'));
    fireEvent.click(btn('Paste'));
    expect(await screen.findByRole('alert')).toHaveTextContent('The correct address starts with localhost.');
    expect(forwardAuthCallback).not.toHaveBeenCalled();
    expect(field().value).toBe('');
    // Paste stays the button, so a second copy and one tap is all it takes.
    expect(btn('Paste')).toBeEnabled();
  });

  test('an empty clipboard has its own message', async () => {
    readText.mockResolvedValue('  ');
    render(<AuthBanner />);
    fireEvent.click(btn('Next'));
    fireEvent.click(btn('Paste'));
    expect(await screen.findByRole('alert')).toHaveTextContent('There is no text to paste');
    expect(forwardAuthCallback).not.toHaveBeenCalled();
  });

  test('a refused clipboard falls back to the field, with the focus in it', async () => {
    readText.mockRejectedValue(new Error('NotAllowedError'));
    render(<AuthBanner />);
    fireEvent.click(btn('Next'));
    fireEvent.click(btn('Paste'));
    expect(await screen.findByText('Hold the field, then tap Paste')).toBeInTheDocument();
    expect(document.activeElement).toBe(field());
    expect(btn('Continue')).toBeDisabled();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  test('with no clipboard (a plain http address) the field is there from the start', async () => {
    setClipboard(undefined);
    render(<AuthBanner />);
    fireEvent.click(btn('Next'));
    expect(screen.queryByRole('button', { name: 'Paste' })).not.toBeInTheDocument();
    expect(document.activeElement).toBe(field());
    expect(btn('Continue')).toBeDisabled();
    fireEvent.change(field(), { target: { value: 'localhost:1/cb?code=x' } });
    fireEvent.click(btn('Continue'));
    await waitFor(() => expect(forwardAuthCallback).toHaveBeenCalledWith('a1', 'http://localhost:1/cb?code=x'));
  });

  test('a typed address turns Paste into Continue, and Enter sends it', async () => {
    render(<AuthBanner />);
    fireEvent.click(btn('Next'));
    fireEvent.change(field(), { target: { value: 'localhost:1/cb?code=x' } });
    expect(btn('Continue')).toBeEnabled();
    fireEvent.keyDown(field(), { key: 'Enter' });
    await waitFor(() => expect(forwardAuthCallback).toHaveBeenCalledTimes(1));
    expect(readText).not.toHaveBeenCalled();
  });

  test('a wrong typed address shows why, and an edit clears it', () => {
    render(<AuthBanner />);
    fireEvent.click(btn('Next'));
    fireEvent.change(field(), { target: { value: 'https://d-1.awsapps.com/start' } });
    fireEvent.keyDown(field(), { key: 'Enter' });
    expect(screen.getByRole('alert')).toHaveTextContent('starts with localhost');
    expect(field().value).toBe('https://d-1.awsapps.com/start');
    fireEvent.change(field(), { target: { value: 'localhost:1' } });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(forwardAuthCallback).not.toHaveBeenCalled();
  });

  test('a wrong web address from the clipboard shows in the field', async () => {
    readText.mockResolvedValue('https://example.com/start');
    render(<AuthBanner />);
    fireEvent.click(btn('Next'));
    fireEvent.click(btn('Paste'));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(field().value).toBe('https://example.com/start');
    expect(btn('Paste')).toBeEnabled();
    // Leaving the step drops it, so it does not come back looking ready to send.
    fireEvent.click(btn('Back'));
    fireEvent.click(btn('Next'));
    expect(field().value).toBe('');
    expect(btn('Paste')).toBeEnabled();
  });

  test('a good address that the daemon refused can be sent again', async () => {
    readText.mockResolvedValue('localhost:1/cb?code=x');
    forwardAuthCallback.mockRejectedValueOnce(new Error('POST /x failed: 502 — Could not reach the sign-in'));
    render(<AuthBanner />);
    fireEvent.click(btn('Next'));
    fireEvent.click(btn('Paste'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not reach the sign-in');
    expect(field().value).toBe('localhost:1/cb?code=x');
    fireEvent.click(btn('Paste'));
    await waitFor(() => expect(forwardAuthCallback).toHaveBeenCalledTimes(2));
  });

  test('a sign-in that closes while the phone asks for the clipboard is not sent', async () => {
    let give: (t: string) => void = () => {};
    readText.mockImplementation(() => new Promise((res) => { give = res; }));
    render(<AuthBanner />);
    fireEvent.click(btn('Next'));
    fireEvent.click(btn('Paste'));
    act(() => { useAuth.setState({ requests: [] }); });
    await act(async () => { give('localhost:1/cb?code=x'); });
    expect(forwardAuthCallback).not.toHaveBeenCalled();
    expect(screen.queryByTestId('auth-banner')).not.toBeInTheDocument();
  });

  test('on a desktop, Next goes to Done, which closes the sign-in; pasting is one more step', async () => {
    setWidth(1280);
    render(<AuthBanner />);
    fireEvent.click(btn('Next'));
    expect(screen.getByText('Finish in your browser')).toBeInTheDocument();
    // jsdom's page is on localhost: the browser is on the daemon's own Mac.
    expect(screen.getByText('The sign-in returns to the thread automatically')).toBeInTheDocument();
    fireEvent.click(btn('Paste address'));
    expect(screen.getByText('Paste the page address')).toBeInTheDocument();
    fireEvent.click(btn('Back'));
    fireEvent.click(btn('Done'));
    await waitFor(() => expect(completeAuth).toHaveBeenCalledWith('a1'));
  });

  test('the second click of a double click on Next does not press Done', () => {
    setWidth(1280);
    render(<AuthBanner />);
    fireEvent.click(btn('Next'), { detail: 1 });
    fireEvent.click(btn('Done'), { detail: 2 });
    expect(completeAuth).not.toHaveBeenCalled();
  });

  test('a hosted desktop goes to the paste step: its callback can never return by itself', () => {
    setWidth(1280);
    setHostContextForTest({ hosted: true });
    render(<AuthBanner />);
    fireEvent.click(btn('Next'));
    expect(screen.getByText('Paste the page address')).toBeInTheDocument();
    fireEvent.click(btn('Back'));
    expect(openLink()).toBeInTheDocument();
  });

  test('a larger text size gives a desktop the second row', () => {
    setWidth(1280);
    useSettings.setState({ textScale: 1.5 });
    render(<AuthBanner />);
    expect(screen.getByTestId('auth-banner-body')).toContainElement(btn('Copy link'));
  });
});
