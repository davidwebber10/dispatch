import { render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AlertBell } from './AlertBell';
import { useTabs } from '../../stores/tabs';
import * as push from '../../lib/push';
import type { Terminal } from '../../api/types';

// Alerts fire on any thread's settle (core push/notify.ts), whatever its harness. The bell was
// Claude and Codex only, so a Grok, OpenCode or Antigravity thread could not turn its alerts on.

const tab = (type: string): Terminal => ({ id: 't1', sessionId: 's1', type, label: 'T', config: {}, status: 'idle', createdAt: '2026-12-09T00:00:00Z' } as unknown as Terminal);

beforeEach(() => { vi.spyOn(push, 'canReceiveAlerts').mockReturnValue(true); });
afterEach(() => { vi.restoreAllMocks(); useTabs.setState({ byProject: {} } as any); });

describe('the alert bell', () => {
  it.each(['claude-code', 'codex', 'grok', 'opencode', 'antigravity'])('shows for a %s thread', (type) => {
    useTabs.setState({ byProject: { s1: [tab(type)] } } as any);
    render(<AlertBell terminalId="t1" bar />);
    expect(screen.getByRole('button', { name: 'Turn on alerts for this thread' })).toBeTruthy();
  });

  it('does not show for a shell', () => {
    useTabs.setState({ byProject: { s1: [tab('shell')] } } as any);
    const { container } = render(<AlertBell terminalId="t1" bar />);
    expect(container.innerHTML).toBe('');
  });
});
