import { render, screen, fireEvent } from '@testing-library/react';
import { test, expect, beforeEach, vi } from 'vitest';
import { RunnerView } from './RunnerView';
import { useAgents } from '../../stores/agents';

vi.mock('../tabs/LazyTerminalTab', () => ({ TerminalTab: ({ terminalId }: { terminalId: string }) => <div data-testid="raw-terminal">{terminalId}</div> }));
vi.mock('../../api/client', () => ({ api: { markRunOpened: vi.fn(), cancelRun: vi.fn() } }));

const sched = { id: 'a1', name: 'Nightly', provider: 'claude-code' } as any;
const base = { id: 'r1', scheduleId: 'a1', terminalId: 't1', startedAt: '2026-06-18T00:00:00Z', completedAt: '2026-06-18T00:00:30Z', costUsd: 0.4, totalTokens: 10 };

function open(status: string) {
  useAgents.setState({ schedules: [sched], runs: [{ ...base, status } as any], runSteps: { r1: [] }, loadRunSteps: vi.fn() } as any);
  const view = render(<RunnerView runId="r1" onBack={() => {}} />);
  fireEvent.click(screen.getByTitle('Toggle raw output'));
  return view;
}

beforeEach(() => { useAgents.setState({ runs: [], schedules: [], runSteps: {} } as any); });

test('the Raw tab of a finished run does not attach to its terminal (an attach could start the run again)', () => {
  for (const status of ['succeeded', 'failed', 'cancelled']) {
    const { unmount } = open(status);
    expect(screen.queryByTestId('raw-terminal')).toBeNull();
    expect(screen.getByText(/finished/i)).toBeInTheDocument();
    unmount();
  }
});

test('the Raw tab of an unfinished run (including idle) still shows its terminal', () => {
  for (const status of ['queued', 'starting', 'working', 'needs_input', 'idle']) {
    const { unmount } = open(status);
    expect(screen.getByTestId('raw-terminal')).toHaveTextContent('t1');
    unmount();
  }
});

test('a run that waits for an approval shows the card with the call; a finished run has none', async () => {
  const { api } = await import('../../api/client');
  (api as any).getApprovals = vi.fn().mockResolvedValue({ mode: 'smart', blocked: [], pending: { requestId: 'held-1', toolName: 'Bash', input: { command: 'npm publish' } } });
  (api as any).answerPermission = vi.fn().mockResolvedValue(undefined);
  const { unmount } = open('needs_input');
  expect(await screen.findByText('npm publish')).toBeInTheDocument();
  expect(screen.getByText(/needs you/)).toBeInTheDocument(); // never the wire word `needs_input`
  expect(screen.getByText('The run waits for you before it does this.')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Allow once' }));
  expect((api as any).answerPermission).toHaveBeenCalledWith('t1', { requestId: 'held-1', decision: 'allow' });
  unmount();
  open('succeeded');
  expect(screen.queryByTestId('approval-cards')).toBeNull();
});
