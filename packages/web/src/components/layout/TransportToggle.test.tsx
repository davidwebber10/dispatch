import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { vi, beforeEach, afterEach, describe, it, expect } from 'vitest';
import { TransportToggle } from './TransportToggle';
import { useTabs } from '../../stores/tabs';
import { useThreadStatus } from '../../stores/threadStatus';
import { api } from '../../api/client';
import { useAccounts } from '../../stores/accounts';

function seedTab(tab: Record<string, unknown>) {
  useTabs.setState({ byProject: { s1: [{ id: 't1', sessionId: 's1', type: 'claude-code', config: {}, ...tab } as any] } });
}

beforeEach(() => {
  useTabs.setState({ byProject: {}, openTabIds: [], activeTabId: null, tabSession: {} });
  useThreadStatus.setState({ byTerminal: {} });
  vi.restoreAllMocks();
});
afterEach(() => vi.restoreAllMocks());

describe('TransportToggle', () => {
  it('renders nothing for a non-AI (shell) tab', () => {
    seedTab({ type: 'shell', externalId: 'e1' });
    const { container } = render(<TransportToggle terminalId="t1" />);
    expect(container).toBeEmptyDOMElement();
  });

  it('disables the switch target until the thread has an external_id', () => {
    seedTab({ type: 'claude-code', externalId: null, config: {} }); // CLI thread, never ran
    render(<TransportToggle terminalId="t1" />);
    expect(screen.getByRole('button', { name: /pretty/i })).toBeDisabled();
  });

  it('a Codex CLI thread on an added account cannot go Pretty, and says why', () => {
    const cli = { id: 'cli', label: 'CLI login', isCli: true, addedAt: null };
    useAccounts.setState({ view: { claude: [cli], codex: [cli, { id: 'cx2', label: 'Work', isCli: false, addedAt: 'x' }], defaults: { claude: 'cli', codex: 'cli' } } as any });
    try {
      seedTab({ type: 'codex', externalId: 'e1', config: { accountId: 'cx2' } });
      const { unmount } = render(<TransportToggle terminalId="t1" />);
      expect(screen.getByRole('button', { name: /pretty/i })).toBeDisabled();
      expect(screen.getByRole('button', { name: /pretty/i })).toHaveAttribute('title', expect.stringMatching(/CLI login only/));
      unmount();
      seedTab({ type: 'codex', externalId: 'e1', config: { accountId: 'cli' } });
      render(<TransportToggle terminalId="t1" />);
      expect(screen.getByRole('button', { name: /pretty/i })).toBeEnabled();
    } finally { useAccounts.setState({ view: null }); }
  });

  it('a Codex thread with no saved account may try: the daemon knows its login, and a refusal is shown', async () => {
    const cli = { id: 'cli', label: 'CLI login', isCli: true, addedAt: null };
    useAccounts.setState({ view: { claude: [cli], codex: [cli, { id: 'cx2', label: 'Work', isCli: false, addedAt: 'x' }], defaults: { claude: 'cli', codex: 'cx2' } } as any });
    try {
      seedTab({ type: 'codex', externalId: 'e1', config: {} });
      vi.spyOn(api, 'switchTransport').mockRejectedValue(new Error('POST /api/terminals/t1/transport failed: 409 — Runs on the CLI login only.'));
      render(<TransportToggle terminalId="t1" />);
      const pretty = screen.getByRole('button', { name: /pretty/i });
      fireEvent.click(pretty);
      const notice = await screen.findByRole('alertdialog', { name: 'Could not switch to Pretty' });
      expect(within(notice).getByText('Runs on the CLI login only.')).toBeInTheDocument(); // the reason alone, no request text
      expect(within(notice).queryByRole('button', { name: 'Cancel' })).toBeNull();
      fireEvent.click(within(notice).getByRole('button', { name: 'OK' }));
      expect(screen.queryByRole('alertdialog')).toBeNull();
    } finally { useAccounts.setState({ view: null }); }
  });

  it('a failed switch from Pretty to CLI shows its reason too', async () => {
    seedTab({ type: 'claude-code', externalId: 'e1', config: { transport: 'structured' } });
    vi.spyOn(api, 'switchTransport').mockRejectedValue(new Error('POST /api/terminals/t1/transport failed: 409 — A coordinator must stay on Pretty.'));
    render(<TransportToggle terminalId="t1" />);
    fireEvent.click(screen.getByRole('button', { name: /cli/i }));
    const notice = await screen.findByRole('alertdialog', { name: 'Could not switch to CLI' });
    expect(within(notice).getByText('A coordinator must stay on Pretty.')).toBeInTheDocument();
  });

  it('a switch that fails after "Stop and switch" shows its reason', async () => {
    seedTab({ type: 'claude-code', externalId: 'e1', config: { transport: 'structured' } });
    useThreadStatus.setState({ byTerminal: { t1: { threadStatus: 'working' } } });
    vi.spyOn(api, 'switchTransport').mockRejectedValue(new Error('It did not stop.'));
    render(<TransportToggle terminalId="t1" />);
    fireEvent.click(screen.getByRole('button', { name: /cli/i }));
    fireEvent.click(await screen.findByRole('button', { name: 'Stop and switch' }));
    const notice = await screen.findByRole('alertdialog', { name: 'Could not switch to CLI' });
    expect(within(notice).getByText('It did not stop.')).toBeInTheDocument();
  });

  it('switches a CLI thread to Pretty and reloads tabs', async () => {
    seedTab({ type: 'claude-code', externalId: 'e1', config: {} });
    const spy = vi.spyOn(api, 'switchTransport').mockResolvedValue({} as any);
    vi.spyOn(api, 'listTerminals').mockResolvedValue([]);
    render(<TransportToggle terminalId="t1" />);
    fireEvent.click(screen.getByRole('button', { name: /pretty/i }));
    await waitFor(() => expect(spy).toHaveBeenCalledWith('t1', 'structured'));
  });

  it('mid-turn it still switches, after asking: stop the turn and restart in the other mode (2026-11-06)', async () => {
    seedTab({ type: 'claude-code', externalId: 'e1', config: {} });
    useThreadStatus.setState({ byTerminal: { t1: { threadStatus: 'working' } } });
    const spy = vi.spyOn(api, 'switchTransport').mockResolvedValue({} as any);
    render(<TransportToggle terminalId="t1" />);
    const pretty = screen.getByRole('button', { name: /pretty/i });
    expect(pretty).toBeEnabled();
    expect(screen.getByRole('group', { name: 'Transport' }).style.opacity).toBe('1');
    fireEvent.click(pretty);
    expect(spy).not.toHaveBeenCalled(); // asks first
    const ask = screen.getByRole('alertdialog', { name: 'Switch to Pretty now?' });
    expect(ask.textContent).toContain('stops the current turn');
    fireEvent.click(within(ask).getByRole('button', { name: 'Stop and switch' }));
    await waitFor(() => expect(spy).toHaveBeenCalledWith('t1', 'structured', { force: true }));
  });

  it('between turns it switches straight away, without asking', async () => {
    seedTab({ type: 'claude-code', externalId: 'e1', config: {} });
    useThreadStatus.setState({ byTerminal: { t1: { threadStatus: 'idle' } } });
    const spy = vi.spyOn(api, 'switchTransport').mockResolvedValue({} as any);
    render(<TransportToggle terminalId="t1" />);
    fireEvent.click(screen.getByRole('button', { name: /pretty/i }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    await waitFor(() => expect(spy).toHaveBeenCalledWith('t1', 'structured'));
  });

  it('is at full opacity when a switch IS available (between turns)', () => {
    seedTab({ type: 'claude-code', externalId: 'e1', config: {} });
    useThreadStatus.setState({ byTerminal: { t1: { threadStatus: 'idle' } } });
    render(<TransportToggle terminalId="t1" />);
    expect(screen.getByRole('group', { name: 'Transport' }).style.opacity).toBe('1');
  });

  it('switches a Pretty thread back to CLI', async () => {
    seedTab({ type: 'claude-code', externalId: 'e1', config: { transport: 'structured' } });
    const spy = vi.spyOn(api, 'switchTransport').mockResolvedValue({} as any);
    vi.spyOn(api, 'listTerminals').mockResolvedValue([]);
    render(<TransportToggle terminalId="t1" />);
    fireEvent.click(screen.getByRole('button', { name: /cli/i }));
    await waitFor(() => expect(spy).toHaveBeenCalledWith('t1', 'pty'));
  });
});
