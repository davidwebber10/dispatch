import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, within } from '@testing-library/react';
import { createPluginSdk } from './facade';
import { useProjects } from '../stores/projects';
import activate, { inferKind } from '../../../plugins/previews/web.js';

// Voice sends (4.17.0): an item that the voice sent during Talk is an ordinary Inbox item with
// `source: 'voice'`. The Inbox marks it, and it knows two new looks: a card, and a picture by its web address.

const NOW = Date.now();
const iso = (ago: number) => new Date(NOW - ago).toISOString();
const DOCS = [
  { id: 'v1', source: 'voice', sessionId: 's1', terminalId: null, title: 'Jeff freight email', kind: 'card', text: 'Freight is up 6%.', url: 'https://mail.example.com/m/1', fields: [{ label: 'From', value: 'Jeff Hill' }], files: [], createdAt: iso(1000), seenAt: null },
  { id: 'v2', source: 'voice', sessionId: 's1', terminalId: null, title: 'PDP shot', kind: 'images', url: 'https://img.example.com/pdp.png', files: [], createdAt: iso(2000), seenAt: 'seen' },
  { id: 't1', sessionId: 's1', terminalId: 't1', terminalLabel: 'Perf', title: 'Thread item', kind: 'command', commands: ['make'], text: 'make', files: [], createdAt: iso(3000), seenAt: 'seen' },
];

function setup() {
  useProjects.setState({ sessions: [{ id: 's1', name: 'Alpha' }] as never });
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ secrets: [] }) })));
  const reg: Record<string, any[]> = { views: [], inspectorTabs: [], projectMenu: [], slots: [] };
  const sdk = createPluginSdk('previews');
  activate({
    ...sdk,
    settings: { get: async (f: unknown) => f ?? null, set: async () => {} },
    docs: { ...sdk.docs, entries: vi.fn(async () => DOCS.map((v) => ({ key: `preview:${v.id}`, value: v }))), set: vi.fn(async () => {}) },
    events: { on: () => () => {} },
    register: (c: Record<string, any[]>) => { for (const k of Object.keys(reg)) reg[k].push(...(c[k] ?? [])); },
  } as never);
  return { History: reg.views[0].Component };
}
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const item = (title: string) => screen.getByText(title).closest('[data-testid="preview-item"]') as HTMLElement;

describe('Inbox: items that the voice sent', () => {
  it('knows the card kind', () => {
    expect(inferKind({ kind: 'card', text: 'x', files: [] })).toBe('card');
  });

  it('marks a voice item with the voice tag, and no thread item', async () => {
    const { History } = setup();
    render(<History />);
    await screen.findByText('Jeff freight email');
    expect(within(item('Jeff freight email')).getByTestId('inbox-voice-tag')).toHaveTextContent('Voice');
    expect(within(item('PDP shot')).getByTestId('inbox-voice-tag')).toBeInTheDocument();
    expect(within(item('Thread item')).queryByTestId('inbox-voice-tag')).toBeNull();
  });

  it('shows a picture by its web address, and the tap opens that address', async () => {
    const { History } = setup();
    render(<History />);
    await screen.findByText('PDP shot');
    const open = within(item('PDP shot')).getByRole('link', { name: 'Open PDP shot' });
    expect(open).toHaveAttribute('href', 'https://img.example.com/pdp.png');
    expect(open.querySelector('img')).toHaveAttribute('src', 'https://img.example.com/pdp.png');
  });

  it('opens a card: its body, its fields and an Open link', async () => {
    const { History } = setup();
    render(<History />);
    fireEvent.click(await screen.findByText('Jeff freight email'));
    const card = screen.getByTestId('drop-card');
    expect(card).toHaveTextContent('Freight is up 6%.');
    expect(card).toHaveTextContent('FromJeff Hill');
    expect(within(card).getByRole('link')).toHaveAttribute('href', 'https://mail.example.com/m/1');
  });
});
