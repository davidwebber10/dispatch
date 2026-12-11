import { render, screen, waitFor, fireEvent, within } from '@testing-library/react';
import { vi, test, expect, afterEach, beforeEach } from 'vitest';
import { IntegrationsSection } from './IntegrationsSection';
import { api } from '../../api/client';
import { useSecrets } from '../../stores/secrets';
import type { Integration } from '../../api/types';

beforeEach(() => {
  useSecrets.setState({ status: null, secrets: [], projects: [], configs: [] });
  vi.spyOn(api, 'getSecretsStatus').mockResolvedValue({ connected: true, project: 'acme', config: 'dev', enabled: true, readOnly: false });
});
afterEach(() => vi.restoreAllMocks());

const base = { command: null, args: [], headers: {}, env: {}, createdAt: '2026-01-01', updatedAt: '2026-01-01' };
const INTEGRATIONS: Integration[] = [
  { ...base, id: '1', name: 'linear', type: 'remote', url: 'https://mcp.linear.app/sse', enabled: true, headers: { Authorization: 'Bearer ${LINEAR_TOKEN}', 'X-Legacy': 'abc123secret' } },
  { ...base, id: '2', name: 'sentry', type: 'remote', url: 'https://mcp.sentry.dev/sse', enabled: false },
  { ...base, id: '3', name: 'files', type: 'stdio', command: 'npx', args: ['-y', 'srv'], url: null, enabled: true, env: { ROOT_DIR: '${FILES_ROOT}' } },
];
const rowNames = () => screen.getAllByTestId('integration-row').map((r) => r.getAttribute('data-name'));

test('one "Integrations" group: on ones first, then off; a row is the name, one line, and a switch', async () => {
  vi.spyOn(api, 'listIntegrations').mockResolvedValue({ integrations: INTEGRATIONS });
  render(<IntegrationsSection />);
  await waitFor(() => expect(screen.getByText('linear')).toBeInTheDocument());
  const group = screen.getByRole('group', { name: 'Integrations' });
  expect(rowNames()).toEqual(['linear', 'files', 'sentry']);
  expect(within(group).getByText('https://mcp.linear.app/sse')).toBeInTheDocument();
  expect(within(group).getByText('npx -y srv')).toBeInTheDocument();
  expect(within(group).getByRole('switch', { name: 'linear on' })).toHaveAttribute('aria-checked', 'true');
  expect(within(group).getByRole('switch', { name: 'sentry on' })).toHaveAttribute('aria-checked', 'false');
  // No chips, no counts, no "Added by" lines, no old mono headers on the list.
  expect(screen.queryByText('REMOTE')).not.toBeInTheDocument();
  expect(screen.queryByText('ACTIVE')).not.toBeInTheDocument();
  expect(screen.queryByText(/integrations · /)).not.toBeInTheDocument();
  expect(screen.queryByTestId('integration-creator')).not.toBeInTheDocument();
});

test('the switch turns an integration on or off without opening it', async () => {
  vi.spyOn(api, 'listIntegrations').mockResolvedValue({ integrations: INTEGRATIONS });
  const set = vi.spyOn(api, 'setIntegrationEnabled').mockResolvedValue(undefined as never);
  render(<IntegrationsSection />);
  await waitFor(() => expect(screen.getByText('sentry')).toBeInTheDocument());
  fireEvent.click(screen.getByRole('switch', { name: 'sentry on' }));
  await waitFor(() => expect(set).toHaveBeenCalledWith('2', true));
  expect(screen.queryByTestId('integration-page')).not.toBeInTheDocument();
});

test('explains ${NAME} refs with the connected Doppler project/config, without loading secret values', async () => {
  vi.spyOn(api, 'listIntegrations').mockResolvedValue({ integrations: INTEGRATIONS });
  const listSecrets = vi.spyOn(api, 'listSecrets').mockResolvedValue([]);
  render(<IntegrationsSection />);
  await waitFor(() => expect(screen.getByText(/Dispatch reads NAME from Doppler \(acme\/dev\) when the integration starts/)).toBeInTheDocument());
  expect(screen.getByText(/Write \$\{NAME\} in a header or env value\./)).toBeInTheDocument();
  expect(screen.getByText(/the value never appears in a command line or a config file/)).toBeInTheDocument();
  expect(screen.queryByText(/Doppler is not connected/)).not.toBeInTheDocument();
  expect(listSecrets).not.toHaveBeenCalled();
});

test('hints when Doppler is not connected', async () => {
  vi.spyOn(api, 'listIntegrations').mockResolvedValue({ integrations: INTEGRATIONS });
  vi.spyOn(api, 'getSecretsStatus').mockResolvedValue({ connected: false, project: null, config: null, enabled: true, readOnly: false });
  render(<IntegrationsSection />);
  await waitFor(() => expect(screen.getByText(/Doppler is not connected/)).toBeInTheDocument());
  expect(screen.getByText(/Connect Doppler in Settings → Secrets\./)).toBeInTheDocument();
});

test('no integrations: an empty state with an Add button in place of the card', async () => {
  vi.spyOn(api, 'listIntegrations').mockResolvedValue({ integrations: [] });
  render(<IntegrationsSection />);
  await waitFor(() => expect(screen.getByTestId('empty-state')).toBeInTheDocument());
  expect(within(screen.getByTestId('empty-state')).getByRole('button', { name: 'Add an integration…' })).toBeInTheDocument();
  expect(screen.queryByRole('group', { name: 'Integrations' })).not.toBeInTheDocument();
});

test('a row opens the integration page: who added it, the connection, and the switch', async () => {
  vi.spyOn(api, 'listIntegrations').mockResolvedValue({
    integrations: [{ ...INTEGRATIONS[0], createdBy: { kind: 'owner' } }, INTEGRATIONS[1], { ...INTEGRATIONS[2], createdBy: { kind: 'thread', terminalId: 'abcdef123456', name: 'Fix login' } }],
  });
  render(<IntegrationsSection />);
  await waitFor(() => expect(screen.getByText('linear')).toBeInTheDocument());
  fireEvent.click(screen.getByRole('button', { name: /^linear/ }));
  const page = screen.getByTestId('integration-page');
  expect(within(page).getByTestId('integration-creator')).toHaveTextContent('Added by Owner (signed in)');
  expect(within(page).getByText('https://mcp.linear.app/sse')).toBeInTheDocument();
  // A ${NAME} reference shows; a literal value does not.
  expect(within(page).getByText('Bearer ${LINEAR_TOKEN}')).toBeInTheDocument();
  expect(within(page).queryByText('abc123secret')).not.toBeInTheDocument();
  expect(within(page).getByRole('switch', { name: 'linear on' })).toBeInTheDocument();
  expect(screen.queryByRole('group', { name: 'Integrations' })).not.toBeInTheDocument();

  fireEvent.click(within(page).getByRole('button', { name: 'Back to integrations' }));
  fireEvent.click(screen.getByRole('button', { name: /^sentry/ }));
  expect(within(screen.getByTestId('integration-page')).getByTestId('integration-creator')).toHaveTextContent('Added by Unknown');
  fireEvent.click(screen.getByRole('button', { name: 'Back to integrations' }));
  fireEvent.click(screen.getByRole('button', { name: /^files/ }));
  const files = screen.getByTestId('integration-page');
  expect(within(files).getByTestId('integration-creator')).toHaveTextContent('Added by Thread: Fix login');
  expect(within(files).getByText('npx -y srv')).toBeInTheDocument();
  expect(within(files).getByText('${FILES_ROOT}')).toBeInTheDocument();
});

test('Remove asks first, then removes and goes back to the list', async () => {
  const list = vi.spyOn(api, 'listIntegrations').mockResolvedValue({ integrations: INTEGRATIONS });
  const remove = vi.spyOn(api, 'removeIntegration').mockResolvedValue(undefined as never);
  render(<IntegrationsSection />);
  await waitFor(() => expect(screen.getByText('linear')).toBeInTheDocument());
  fireEvent.click(screen.getByRole('button', { name: /^linear/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Remove integration' }));
  expect(remove).not.toHaveBeenCalled();
  const dialog = screen.getByRole('alertdialog');
  list.mockResolvedValue({ integrations: INTEGRATIONS.slice(1) });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Remove integration' }));
  await waitFor(() => expect(remove).toHaveBeenCalledWith('1'));
  await waitFor(() => expect(screen.queryByTestId('integration-page')).not.toBeInTheDocument());
  expect(screen.queryByText('linear')).not.toBeInTheDocument();
});

test('the add form lives in a sheet: remote by URL, or a local command', async () => {
  vi.spyOn(api, 'listIntegrations').mockResolvedValue({ integrations: INTEGRATIONS });
  const add = vi.spyOn(api, 'addIntegration').mockImplementation(async (input) => ({ ...INTEGRATIONS[0], id: 'new', name: input.name }));
  vi.spyOn(api, 'checkIntegration').mockImplementation(async (id) => ({ ...INTEGRATIONS[0], id, status: { state: 'connected', tools: 4 } }));
  render(<IntegrationsSection />);
  await waitFor(() => expect(screen.getByText('linear')).toBeInTheDocument());
  expect(screen.queryByLabelText('Name')).not.toBeInTheDocument(); // not open inline
  fireEvent.click(within(screen.getByRole('group', { name: 'Integrations' })).getByRole('button', { name: 'Add…' }));
  const addBtn = () => screen.getByRole('button', { name: 'Add integration' });
  expect(addBtn()).toBeDisabled();
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'notion' } });
  fireEvent.change(screen.getByLabelText('URL'), { target: { value: 'https://mcp.notion.com/sse' } });
  fireEvent.change(screen.getByLabelText('Headers'), { target: { value: 'Authorization=Bearer ${NOTION}' } });
  expect(addBtn()).toBeEnabled();
  fireEvent.click(addBtn());
  await waitFor(() => expect(add).toHaveBeenCalledWith({ type: 'remote', name: 'notion', url: 'https://mcp.notion.com/sse', headers: { Authorization: 'Bearer ${NOTION}' } }));
  // The sheet moves on to the check of the new row; Done closes it.
  await waitFor(() => expect(screen.getByTestId('integration-add-headline')).toHaveTextContent('Connected · 4 tools'));
  expect(screen.queryByLabelText('Name')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Done' }));
  await waitFor(() => expect(screen.queryByTestId('integration-add-result')).not.toBeInTheDocument());

  fireEvent.click(screen.getByRole('button', { name: 'Add…' }));
  fireEvent.click(screen.getByRole('radio', { name: 'Local command' }));
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'fs' } });
  fireEvent.change(screen.getByLabelText('Command'), { target: { value: 'npx' } });
  fireEvent.change(screen.getByLabelText('Arguments'), { target: { value: '-y @scope/fs' } });
  fireEvent.change(screen.getByLabelText('Environment'), { target: { value: 'ROOT=/tmp' } });
  fireEvent.click(addBtn());
  await waitFor(() => expect(add).toHaveBeenLastCalledWith({ type: 'stdio', name: 'fs', command: 'npx', args: ['-y', '@scope/fs'], env: { ROOT: '/tmp' } }));
});

test('a refused secret shows the daemon advice in the sheet', async () => {
  vi.spyOn(api, 'listIntegrations').mockResolvedValue({ integrations: INTEGRATIONS });
  vi.spyOn(api, 'addIntegration').mockRejectedValue(new Error('POST failed — "X" looks like a secret; use ${NAME}'));
  render(<IntegrationsSection />);
  await waitFor(() => expect(screen.getByText('linear')).toBeInTheDocument());
  fireEvent.click(screen.getByRole('button', { name: 'Add…' }));
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'x' } });
  fireEvent.change(screen.getByLabelText('URL'), { target: { value: 'https://x.dev' } });
  fireEvent.click(screen.getByRole('button', { name: 'Add integration' }));
  await waitFor(() => expect(screen.getByText(/looks like a secret; use \$\{NAME\}/)).toBeInTheDocument());
  expect(screen.getByLabelText('Name')).toBeInTheDocument(); // the sheet stays open
});

test('Export and Import sit in their own group; an import result is a note, not an error', async () => {
  vi.spyOn(api, 'listIntegrations').mockResolvedValue({ integrations: INTEGRATIONS });
  vi.spyOn(api, 'importIntegrations').mockResolvedValue({ added: ['a'], skipped: [] } as never);
  render(<IntegrationsSection />);
  await waitFor(() => expect(screen.getByText('linear')).toBeInTheDocument());
  const backup = screen.getByRole('group', { name: 'Backup' });
  expect(within(backup).getByRole('button', { name: /^Export/ })).toBeInTheDocument();
  expect(within(backup).getByRole('button', { name: /^Import/ })).toBeInTheDocument();
  const file = new File([JSON.stringify({ version: 1, integrations: [] })], 'i.json', { type: 'application/json' });
  Object.defineProperty(file, 'text', { value: async () => JSON.stringify({ version: 1, integrations: [] }) });
  fireEvent.change(screen.getByTestId('integrations-import-file'), { target: { files: [file] } });
  const note = await screen.findByText(/Imported 1, skipped 0\./);
  expect(note.getAttribute('style') ?? '').not.toContain('status-red');
});

test('a remote row that needs a sign-in, or did not connect, says so on the row', async () => {
  vi.spyOn(api, 'listIntegrations').mockResolvedValue({ integrations: [
    { ...INTEGRATIONS[0], status: { state: 'needs_sign_in', message: 'The sign-in ended. Open Settings > Integrations > linear and click Sign in.' } },
    { ...INTEGRATIONS[2], id: '4', name: 'other', type: 'remote', url: 'https://x.example/mcp', status: { state: 'connected', tools: 3 } },
  ] });
  render(<IntegrationsSection />);
  await waitFor(() => expect(screen.getByText('linear')).toBeInTheDocument());
  const problems = screen.getAllByTestId('integration-row-problem');
  expect(problems).toHaveLength(1);
  expect(problems[0]).toHaveTextContent('Needs sign-in · The sign-in ended.');
  // A healthy row says so too, with its tool count (it used to show only its URL).
  expect(screen.getAllByTestId('integration-row-status')[0]).toHaveTextContent('Connected · 3 tools');
});

test('the page of an OAuth row shows its status and a Sign in button that starts the sign-in', async () => {
  const row = { ...INTEGRATIONS[0], auth: { oauth: true }, status: { state: 'needs_sign_in' as const, message: 'It is not signed in yet.' } };
  vi.spyOn(api, 'listIntegrations').mockResolvedValue({ integrations: [row] });
  const signIn = vi.spyOn(api, 'signInIntegration').mockResolvedValue({ status: { state: 'signing_in' } });
  render(<IntegrationsSection />);
  await waitFor(() => expect(screen.getByText('linear')).toBeInTheDocument());
  fireEvent.click(screen.getByRole('button', { name: /^linear/ }));
  const page = screen.getByTestId('integration-page');
  expect(within(page).getByTestId('integration-status')).toHaveTextContent('Needs sign-in');
  expect(within(page).getByText('It is not signed in yet.')).toBeInTheDocument();
  fireEvent.click(within(page).getByRole('button', { name: 'Sign in' }));
  await waitFor(() => expect(signIn).toHaveBeenCalledWith('1'));
});

test('the sign-in settings save as one object; nothing is hidden unless listed; a typed-in client secret cannot be saved', async () => {
  vi.spyOn(api, 'listIntegrations').mockResolvedValue({ integrations: [{ ...INTEGRATIONS[0], status: { state: 'connected', tools: 2 } }] });
  const save = vi.spyOn(api, 'setIntegrationAuth').mockResolvedValue(undefined as never);
  render(<IntegrationsSection />);
  await waitFor(() => expect(screen.getByText('linear')).toBeInTheDocument());
  fireEvent.click(screen.getByRole('button', { name: /^linear/ }));
  const page = screen.getByTestId('integration-page');
  expect(within(page).getByTestId('integration-status')).toHaveTextContent('Connected · 2 tools');
  expect(within(page).queryByRole('button', { name: /Sign in/ })).not.toBeInTheDocument(); // not an OAuth row
  expect(within(page).getByLabelText('Hidden tools')).toHaveValue('');
  const saveBtn = within(page).getByRole('button', { name: 'Save sign-in settings' });
  expect(saveBtn).toBeDisabled();
  fireEvent.click(within(page).getByRole('switch', { name: 'Signs in with OAuth' }));
  fireEvent.change(within(page).getByLabelText('Client ID'), { target: { value: 'cid' } });
  fireEvent.change(within(page).getByLabelText('Client secret'), { target: { value: 'typed-value' } });
  expect(within(page).getByText(/not the secret/)).toBeInTheDocument();
  expect(saveBtn).toBeDisabled();
  fireEvent.change(within(page).getByLabelText('Client secret'), { target: { value: '${CID_SECRET}' } });
  fireEvent.change(within(page).getByLabelText('Scopes'), { target: { value: 'read:a offline_access' } });
  fireEvent.change(within(page).getByLabelText('Callback port'), { target: { value: '41234' } });
  fireEvent.change(within(page).getByLabelText('Hidden tools'), { target: { value: 'delete*\nsend' } });
  fireEvent.click(saveBtn);
  await waitFor(() => expect(save).toHaveBeenCalledWith('1', { oauth: true, clientId: 'cid', clientSecret: '${CID_SECRET}', scopes: 'read:a offline_access', callbackPort: 41234, hiddenTools: ['delete*', 'send'] }));
});

test('the add sheet takes sign-in settings for a remote row', async () => {
  vi.spyOn(api, 'listIntegrations').mockResolvedValue({ integrations: INTEGRATIONS });
  const add = vi.spyOn(api, 'addIntegration').mockResolvedValue(undefined as never);
  render(<IntegrationsSection />);
  await waitFor(() => expect(screen.getByText('linear')).toBeInTheDocument());
  fireEvent.click(screen.getByRole('button', { name: 'Add…' }));
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'docs' } });
  fireEvent.change(screen.getByLabelText('URL'), { target: { value: 'https://mcp.example.com/mcp' } });
  fireEvent.click(screen.getByRole('button', { name: 'Sign-in settings…' }));
  fireEvent.click(screen.getByRole('switch', { name: 'Signs in with OAuth' }));
  fireEvent.change(screen.getByLabelText('Scopes'), { target: { value: 'read:a' } });
  fireEvent.click(screen.getByRole('button', { name: 'Add integration' }));
  await waitFor(() => expect(add).toHaveBeenCalledWith({ type: 'remote', name: 'docs', url: 'https://mcp.example.com/mcp', headers: {}, auth: { oauth: true, scopes: 'read:a' } }));
});

test('a status refresh keeps an unsaved edit of the sign-in settings', async () => {
  const row = { ...INTEGRATIONS[0], auth: { oauth: true }, status: { state: 'signing_in' as const } };
  const list = vi.spyOn(api, 'listIntegrations').mockResolvedValue({ integrations: [row] });
  render(<IntegrationsSection />);
  await waitFor(() => expect(screen.getByText('linear')).toBeInTheDocument());
  fireEvent.click(screen.getByRole('button', { name: /^linear/ }));
  const page = screen.getByTestId('integration-page');
  fireEvent.change(within(page).getByLabelText('Scopes'), { target: { value: 'read:typed' } });
  list.mockResolvedValue({ integrations: [{ ...row, auth: { oauth: true }, status: { state: 'connected' as const, tools: 1 } }] });
  await waitFor(() => expect(within(screen.getByTestId('integration-page')).getByTestId('integration-status')).toHaveTextContent('Connected'), { timeout: 4000 });
  expect(within(screen.getByTestId('integration-page')).getByLabelText('Scopes')).toHaveValue('read:typed');
});

test('a remote row whose start failed offers Sign in even without the OAuth switch', async () => {
  vi.spyOn(api, 'listIntegrations').mockResolvedValue({ integrations: [{ ...INTEGRATIONS[0], status: { state: 'error', message: 'The sign-in did not finish in time. Click Sign in to try again.', signedInAt: '2026-01-01T00:00:00Z' } }] });
  render(<IntegrationsSection />);
  await waitFor(() => expect(screen.getByText('linear')).toBeInTheDocument());
  fireEvent.click(screen.getByRole('button', { name: /^linear/ }));
  expect(within(screen.getByTestId('integration-page')).getByRole('button', { name: 'Sign in again' })).toBeInTheDocument();
});
