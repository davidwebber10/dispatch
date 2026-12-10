// Fast feedback before the build's bundle guard (scripts/check-share-bundle.mjs): ChatBody and the viewer's
// PrettyView, with the share build's shims (viewerShims/map.ts), import no daemon client. The owner's
// controls reach ChatBody as slot props; importing one of them here would pull api/client in.
import { describe, it, expect, vi } from 'vitest';

vi.mock('../api/client', () => { throw new Error('the daemon client (api/client) was imported into the viewer page'); });
vi.mock('../api/structured-socket', () => { throw new Error('the structured socket was imported into the viewer page'); });
vi.mock('../stores/settings', () => import('./viewerShims/settings'));
vi.mock('../stores/navigation', () => import('./viewerShims/navigation'));
vi.mock('../stores/osConnections', () => import('./viewerShims/osConnections'));
vi.mock('../stores/spinnerWords', () => import('./viewerShims/spinnerWords'));
vi.mock('../components/endless/ClaudeLogin', () => import('./viewerShims/ClaudeLogin'));
vi.mock('../components/share/useViewerColor', () => import('./viewerShims/useViewerColor'));
vi.mock('../components/tabs/chat/timeline/InboxSentCard', () => import('./viewerShims/InboxSentCard'));

describe('the viewer page holds no daemon client', () => {
  it('ChatBody imports without api/client', async () => {
    await expect(import('../components/tabs/chat/ChatBody')).resolves.toHaveProperty('ChatBody');
  });
  it('PrettyView imports without api/client', async () => {
    await expect(import('./PrettyView')).resolves.toHaveProperty('PrettyView');
  });
  it('the check has teeth: the owner\'s ChatView (it sends, so it holds the client) fails it', async () => {
    await expect(import('../components/tabs/chat/ChatView')).rejects.toThrow(/mocking a module/) // vitest wraps the factory's throw;
  });
});
