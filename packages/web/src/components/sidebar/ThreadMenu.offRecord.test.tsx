import { useState } from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ThreadMenu } from './ThreadMenu';
import { usePluginRegistry } from '../../plugins/registry';
import { useSecrets } from '../../stores/secrets';
import { api } from '../../api/client';
import * as push from '../../lib/push';
import type { Terminal } from '../../api/types';

// Off the record erases what the event log kept of the thread (memory, Fable review M2): the menu asks
// first when the log holds events of this thread, and its line says so.

const tab = (over: Partial<Terminal> = {}): Terminal => ({ id: 't1', sessionId: 's1', type: 'claude-code', label: 'Fix the login bug', config: {}, status: 'waiting', createdAt: '2026-11-07T00:00:00Z', ...over } as Terminal);
const NAME = 'Off the record';

function Harness({ t }: { t: Terminal }) {
  // The menu closes on a pick (at becomes null), as in the app; the dialog stays.
  const [at, setAt] = useState<{ tab: Terminal; x: number; y: number } | null>({ tab: t, x: 40, y: 60 });
  return <ThreadMenu at={at} onClose={() => setAt(null)} onBranched={() => {}} />;
}

beforeEach(() => {
  usePluginRegistry.setState({ views: [], settings: [], threadMenu: [], projectMenu: [], composerActions: [], slots: [], promoted: [], manifests: [], status: {} });
  useSecrets.setState({ status: null, secrets: [], projects: [], configs: [] });
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({}) }));
  vi.spyOn(push, 'canReceiveAlerts').mockReturnValue(true);
  vi.spyOn(api, 'getSecretsStatus').mockResolvedValue({ connected: false } as never);
  Object.defineProperty(window, 'innerWidth', { value: 1440, configurable: true, writable: true });
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {} }));
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('the thread menu "Off the record" switch', () => {
  it('says that it erases what memory kept', async () => {
    vi.spyOn(api, 'memoryThread').mockResolvedValue({ offRecord: false, logEvents: 0 });
    render(<Harness t={tab()} />);
    expect(await screen.findByRole('switch', { name: NAME })).toHaveTextContent(/erases what memory kept of this thread/);
  });

  it('asks before it erases a thread that has events in the log; Cancel changes nothing', async () => {
    vi.spyOn(api, 'memoryThread').mockResolvedValue({ offRecord: false, logEvents: 12 });
    const put = vi.spyOn(api, 'memorySetOffRecord').mockResolvedValue({ offRecord: true } as never);
    render(<Harness t={tab()} />);
    fireEvent.click(await screen.findByRole('switch', { name: NAME }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent(/Memory kept 12 events of “Fix the login bug”/);
    expect(dialog).toHaveTextContent(/erases what memory kept of this thread/);
    expect(put).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(put).not.toHaveBeenCalled();
  });

  it('the confirm button turns it on', async () => {
    vi.spyOn(api, 'memoryThread').mockResolvedValue({ offRecord: false, logEvents: 1 });
    const put = vi.spyOn(api, 'memorySetOffRecord').mockResolvedValue({ offRecord: true } as never);
    render(<Harness t={tab()} />);
    fireEvent.click(await screen.findByRole('switch', { name: NAME }));
    expect(await screen.findByRole('alertdialog')).toHaveTextContent(/Memory kept 1 event of/);
    fireEvent.click(screen.getByRole('button', { name: 'Erase and go off the record' }));
    await waitFor(() => expect(put).toHaveBeenCalledWith('t1', true));
  });

  it('no question when the log holds nothing of the thread, or when it turns off', async () => {
    const get = vi.spyOn(api, 'memoryThread').mockResolvedValue({ offRecord: false, logEvents: 0 });
    const put = vi.spyOn(api, 'memorySetOffRecord').mockResolvedValue({ offRecord: true } as never);
    const first = render(<Harness t={tab()} />);
    fireEvent.click(await screen.findByRole('switch', { name: NAME }));
    await waitFor(() => expect(put).toHaveBeenCalledWith('t1', true));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    first.unmount();
    get.mockResolvedValue({ offRecord: true, logEvents: 5 });
    render(<Harness t={tab()} />);
    fireEvent.click(await screen.findByRole('switch', { name: NAME }));
    await waitFor(() => expect(put).toHaveBeenCalledWith('t1', false));
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });
});
