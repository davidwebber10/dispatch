// The Share dialog says why the free relay ended a link (hosted relay, Part A).
import { render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Terminal } from '../../api/types';
import { shareApi } from '../../api/share';
import { useShares } from '../../stores/shares';
import { shareSettingsFixture } from '../../test/shareFixture';
import { ShareThreadModal } from './ShareThreadModal';

const claudeTab = { id: 't1', sessionId: 's1', type: 'claude-code', label: 'Fix the build', config: {} } as unknown as Terminal;
beforeEach(() => { vi.restoreAllMocks(); useShares.setState({ live: {}, started: false }); });

describe('ShareThreadModal on the free relay', () => {
  it('a link the relay ended shows the words above the new-link form of its mode', async () => {
    const message = 'The free relay is full today. Use your own: Settings → Sharing → Use my own server.';
    vi.spyOn(shareApi, 'getShareServerSettings').mockResolvedValue(shareSettingsFixture({ url: null, hosted: true, hostedUrl: 'https://lookwith.me' }));
    vi.spyOn(shareApi, 'getThreadShares').mockResolvedValue({ view: null, interact: null, notice: { mode: 'view', code: 'budget', message, at: 1 } });
    render(<ShareThreadModal tab={claudeTab} onClose={() => {}} />);
    const panel = await screen.findByTestId('share-section-view');
    expect((await within(panel).findByTestId('share-relay-notice')).textContent).toBe(message);
    expect(within(screen.getByTestId('share-section-interact')).queryByTestId('share-relay-notice')).toBeNull();
  });
});
