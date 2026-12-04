import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { ThreadMenu } from './ThreadMenu';
import { usePluginRegistry } from '../../plugins/registry';
import { shareApi } from '../../api/share';
import { useShares } from '../../stores/shares';
import { shareSettingsFixture } from '../../test/shareFixture';
import { setHostContextForTest } from '../../lib/hostContext';
import type { Terminal } from '../../api/types';

// Share a thread live (spec 2026-12-01): "Share…" in the thread menu opens the Share dialog.

const tab = (over: Partial<Terminal> = {}): Terminal => ({ id: 't1', sessionId: 's1', type: 'claude-code', label: 'Fix the login bug', config: {}, status: 'idle', createdAt: '2026-11-07T00:00:00Z', ...over } as Terminal);

function viewport(phone: boolean) {
  Object.defineProperty(window, 'innerWidth', { value: phone ? 390 : 1440, configurable: true, writable: true });
  Object.defineProperty(window, 'innerHeight', { value: 844, configurable: true, writable: true });
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: phone, media: query, addEventListener: () => {}, removeEventListener: () => {} }));
}

beforeEach(() => {
  usePluginRegistry.setState({ views: [], settings: [], threadMenu: [], projectMenu: [], composerActions: [], slots: [], promoted: [], manifests: [], status: {} });
  useShares.setState({ live: {}, started: false });
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({}) }));
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); setHostContextForTest({}); });

describe.each([['desktop', false], ['phone', true]] as const)('the Share… row (%s)', (_name, phone) => {
  beforeEach(() => viewport(phone));

  it('opens the Share dialog for that thread', async () => {
    vi.spyOn(shareApi, 'getShareServerSettings').mockResolvedValue(shareSettingsFixture());
    vi.spyOn(shareApi, 'getThreadShares').mockResolvedValue({ view: null, interact: null });
    render(<ThreadMenu at={{ tab: tab(), x: 10, y: 10 }} onClose={() => {}} onBranched={() => {}} />);
    const row = screen.getByRole('button', { name: 'Share…' });
    expect(row.textContent).toContain('A live link someone else can watch');
    fireEvent.click(row);
    expect(await screen.findByRole('dialog', { name: 'Share thread' })).toBeTruthy();
    expect((await screen.findAllByRole('button', { name: /^Create (View only|Interact) link$/ })).length).toBeGreaterThan(0);
  });
});

describe('the Share… row is not offered', () => {
  beforeEach(() => viewport(false));
  it('on a shell or a notes tab', () => {
    render(<ThreadMenu at={{ tab: tab({ type: 'shell' }), x: 10, y: 10 }} onClose={() => {}} onBranched={() => {}} />);
    expect(screen.queryByRole('button', { name: 'Share…' })).toBeNull();
  });
  it('to a business person (profile flag "share")', () => {
    setHostContextForTest({ profile: 'business', hosted: true });
    render(<ThreadMenu at={{ tab: tab(), x: 10, y: 10 }} onClose={() => {}} onBranched={() => {}} />);
    expect(screen.queryByRole('button', { name: 'Share…' })).toBeNull();
  });
});
