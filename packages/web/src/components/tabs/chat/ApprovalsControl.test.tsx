import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { ApprovalsControl } from './ApprovalsControl';
import { api } from '../../../api/client';
import { useTabs } from '../../../stores/tabs';

vi.mock('../../../api/client', () => ({ api: { getApprovals: vi.fn(), setApprovals: vi.fn() } }));

describe('ApprovalsControl', () => {
  beforeEach(() => {
    vi.mocked(api.getApprovals).mockReset().mockResolvedValue({ mode: 'smart', blocked: [], pending: null });
    vi.mocked(api.setApprovals).mockReset().mockResolvedValue({ mode: 'auto', live: true } as any);
    useTabs.setState({ byProject: { p: [{ id: 't1', type: 'claude-code', config: { transport: 'structured' } }] } } as any);
  });
  it('names the modes by what they do: the saved value `smart` is Auto, and `auto` is Skip', async () => {
    render(<ApprovalsControl terminalId="t1" />);
    expect((await screen.findByRole('button', { name: 'Auto' })).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['Auto', 'Ask', 'Skip']);
    fireEvent.click(screen.getByRole('button', { name: 'Skip' }));
    await waitFor(() => expect(api.setApprovals).toHaveBeenCalledWith('t1', 'auto'));
  });
});
