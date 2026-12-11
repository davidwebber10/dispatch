import { render, screen, waitFor, fireEvent, within } from '@testing-library/react';
import { vi, test, expect, afterEach, beforeEach } from 'vitest';
import { IntegrationsSection } from './IntegrationsSection';
import { api } from '../../api/client';
import { useSecrets } from '../../stores/secrets';
import type { Integration } from '../../api/types';

const base = { command: null, args: [], headers: {}, env: {}, createdAt: '2026-01-01', updatedAt: '2026-01-01' };
const ZENDESK: Integration = { ...base, id: 'z', name: 'zendesk', type: 'remote', url: 'https://mcp.zendesk.example/mcp', enabled: true };

beforeEach(() => {
  useSecrets.setState({ status: null, secrets: [], projects: [], configs: [] });
  vi.spyOn(api, 'getSecretsStatus').mockResolvedValue({ connected: true, project: 'acme', config: 'dev', enabled: true, readOnly: false });
});
afterEach(() => vi.restoreAllMocks());

test('adding a server that needs a sign-in shows Sign in in the add sheet at once, with no thread involved', async () => {
  vi.spyOn(api, 'listIntegrations').mockResolvedValue({ integrations: [] });
  vi.spyOn(api, 'checkIntegrations').mockResolvedValue({ integrations: [] });
  vi.spyOn(api, 'addIntegration').mockResolvedValue({ ...ZENDESK, live: { updated: [], needRestart: [] } });
  const check = vi.spyOn(api, 'checkIntegration').mockResolvedValue({ ...ZENDESK, auth: { oauth: true }, status: { state: 'needs_sign_in', message: 'It is not signed in yet.' } });
  const signIn = vi.spyOn(api, 'signInIntegration').mockResolvedValue({ status: { state: 'signing_in', message: 'Finish the sign-in in the browser window that opened on this computer.' } });
  render(<IntegrationsSection />);
  fireEvent.click(await screen.findByRole('button', { name: 'Add an integration…' }));
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'zendesk' } });
  fireEvent.change(screen.getByLabelText('URL'), { target: { value: ZENDESK.url } });
  fireEvent.click(screen.getByRole('button', { name: 'Add integration' }));
  const result = await screen.findByTestId('integration-add-result');
  await waitFor(() => expect(within(result).getByTestId('integration-add-headline')).toHaveTextContent('Sign in to finish'));
  expect(check).toHaveBeenCalledWith('z', false);
  fireEvent.click(within(result).getByRole('button', { name: 'Sign in' }));
  await waitFor(() => expect(signIn).toHaveBeenCalledWith('z'));
  await waitFor(() => expect(within(result).getByTestId('integration-add-headline')).toHaveTextContent('Signing in…'));
});

test('the add sheet names the running threads that get the tools after a restart, and restarts the idle ones', async () => {
  vi.spyOn(api, 'listIntegrations').mockResolvedValue({ integrations: [] });
  vi.spyOn(api, 'checkIntegrations').mockResolvedValue({ integrations: [] });
  vi.spyOn(api, 'addIntegration').mockResolvedValue({ ...ZENDESK, live: { updated: [{ id: 'a', label: 'Pretty one', type: 'claude-code' }], needRestart: [{ id: 'b', label: 'Codex job', type: 'codex', busy: false }, { id: 'c', label: 'Busy one', type: 'grok', busy: true }] } });
  vi.spyOn(api, 'checkIntegration').mockResolvedValue({ ...ZENDESK, status: { state: 'connected', tools: 12 } });
  const relaunch = vi.spyOn(api, 'relaunchTerminal').mockResolvedValue({} as never);
  render(<IntegrationsSection />);
  fireEvent.click(await screen.findByRole('button', { name: 'Add an integration…' }));
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'zendesk' } });
  fireEvent.change(screen.getByLabelText('URL'), { target: { value: ZENDESK.url } });
  fireEvent.click(screen.getByRole('button', { name: 'Add integration' }));
  const liveBox = await screen.findByTestId('integration-add-live');
  await waitFor(() => expect(screen.getByTestId('integration-add-headline')).toHaveTextContent('Connected · 12 tools'));
  expect(liveBox).toHaveTextContent('1 running thread got its tools now');
  expect(liveBox).toHaveTextContent('2 running threads get these tools after a restart');
  expect(liveBox).toHaveTextContent('Busy one · working now, restart it when it finishes');
  fireEvent.click(within(liveBox).getByRole('button', { name: 'Restart the idle one' }));
  await waitFor(() => expect(relaunch).toHaveBeenCalledWith('b'));
  expect(relaunch).not.toHaveBeenCalledWith('c');
});

test('every row that is on says how it is: Connected with its tools, Needs sign-in with Sign in, Can\'t connect with Retry', async () => {
  const rows: Integration[] = [
    { ...ZENDESK, auth: { oauth: true }, status: { state: 'needs_sign_in', message: 'It is not signed in yet.' } },
    { ...ZENDESK, id: 'l', name: 'linear', status: { state: 'connected', tools: 23 } },
    { ...ZENDESK, id: 'd', name: 'docs', status: { state: 'error', message: 'Dispatch could not reach docs.example: the connection was refused (ECONNREFUSED).' } },
  ];
  vi.spyOn(api, 'listIntegrations').mockResolvedValue({ integrations: rows });
  const checkAll = vi.spyOn(api, 'checkIntegrations').mockResolvedValue({ integrations: rows });
  const signIn = vi.spyOn(api, 'signInIntegration').mockResolvedValue({ status: null });
  const retry = vi.spyOn(api, 'checkIntegration').mockResolvedValue(rows[2]);
  render(<IntegrationsSection />);
  await waitFor(() => expect(checkAll).toHaveBeenCalledTimes(1)); // opening the page checks every row
  const row = (n: string) => screen.getAllByTestId('integration-row').find((r) => r.getAttribute('data-name') === n)!;
  await waitFor(() => expect(within(row('linear')).getByTestId('integration-row-status')).toHaveTextContent('Connected · 23 tools'));
  expect(within(row('zendesk')).getByTestId('integration-row-problem')).toHaveTextContent('Needs sign-in');
  expect(within(row('docs')).getByTestId('integration-row-problem')).toHaveTextContent("Can't connect · Dispatch could not reach docs.example");
  fireEvent.click(within(row('zendesk')).getByRole('button', { name: 'Sign in to zendesk' }));
  await waitFor(() => expect(signIn).toHaveBeenCalledWith('z'));
  fireEvent.click(within(row('docs')).getByRole('button', { name: 'Retry docs' }));
  await waitFor(() => expect(retry).toHaveBeenCalledWith('d', true));
  expect(screen.queryByTestId('integration-page')).not.toBeInTheDocument(); // the buttons do not open the row
});
