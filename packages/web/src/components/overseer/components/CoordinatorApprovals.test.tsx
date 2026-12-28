import { it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { CoordinatorApprovals } from './CoordinatorApprovals';
import { useOverseer } from '../store';
import { api } from '../../../api/client';

it('a tool that the Control Plane waits for shows its card above the composer', async () => {
  vi.spyOn(api, 'getApprovals').mockResolvedValue({ mode: 'smart', blocked: [], pending: null } as any);
  useOverseer.setState({ coordinatorId: 'c1', coordinatorItems: [], coordinatorPending: { requestId: 'r1', toolName: 'Bash', input: { command: 'gh pr merge 7' } } } as any);
  render(<CoordinatorApprovals />);
  expect(await screen.findByText('gh pr merge 7')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Allow once' })).toBeInTheDocument();
});
