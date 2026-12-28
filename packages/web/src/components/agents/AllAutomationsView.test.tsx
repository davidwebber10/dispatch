import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { api } from '../../api/client';
import { AllAutomationsView, sortAutomations, statusesOf, timeUntil, triggerOf, type AutomationItem } from './AllAutomationsView';
import { useProjects } from '../../stores/projects';
import { useTabs } from '../../stores/tabs';
import { useAgents } from '../../stores/agents';
import { useAgentUI } from '../../stores/agentUI';

// Owner, 2026-11-28: "add automations as an option in the Projects Threads toggle ... same + ability to
// add, pick project, etc. filter by project. Lots of filters like threads."

const daily = JSON.stringify({ type: 'daily', time: '09:00' });
const hourly = JSON.stringify({ type: 'interval', everyMinutes: 60 });
const ag = (over: Partial<AutomationItem>) => ({
  scheduleId: 'x', name: 'x', provider: 'claude-code', enabled: true, nextRunAt: null, spendUsd: 0, runCount: 0, lastRunAt: null, running: false,
  scheduleKind: 'recurring', recurrenceRule: daily, consecutiveFailures: 0, createdAt: '2026-11-01T00:00:00Z', lastRunStatus: null, lastRunModel: null, ...over,
}) as any;
const overview = (projects: { projectId: string; projectName: string; agents: any[] }[]) => ({
  totalSpendUsd: 1.5, totalRuns: 3, runningCount: 0, agentCount: projects.reduce((n, p) => n + p.agents.length, 0),
  projects: projects.map((p) => ({ ...p, spendUsd: 0, runningCount: 0 })),
});
const ALL = overview([
  { projectId: 'A', projectName: 'Alpha', agents: [
    ag({ scheduleId: 'a1', name: 'Nightly tests', nextRunAt: '2099-01-01T09:00:00Z', lastRunStatus: 'succeeded', lastRunModel: 'opus', lastRunAt: '2026-11-27T09:00:00Z', createdAt: '2026-11-02T00:00:00Z' }),
    ag({ scheduleId: 'a2', name: 'Weekly report', enabled: false, scheduleKind: 'one-shot', recurrenceRule: null, createdAt: '2026-11-20T00:00:00Z' }),
  ] },
  { projectId: 'B', projectName: 'Beta', agents: [
    ag({ scheduleId: 'b1', name: 'Hourly sync', provider: 'codex', recurrenceRule: hourly, nextRunAt: '2098-01-01T00:00:00Z', lastRunStatus: 'failed', consecutiveFailures: 1, lastRunAt: '2026-11-28T00:00:00Z', createdAt: '2026-11-10T00:00:00Z' }),
  ] },
  { projectId: 'C', projectName: 'Gamma', agents: [ag({ scheduleId: 'c1', name: 'Docs sweep', running: true, lastRunStatus: 'working' })] },
]);

const names = () => Array.from(document.querySelectorAll('[data-automation-id]')).map((r) => r.getAttribute('data-automation-id'));
const openFilters = () => fireEvent.click(screen.getByRole('button', { name: /^Filters/ }));
const openSection = (title: string) => { const b = screen.getByRole('button', { name: new RegExp(`^${title}: `) }); if (b.getAttribute('aria-expanded') !== 'true') fireEvent.click(b); };
const show = async (ui: React.ReactElement) => { const r = render(ui); await waitFor(() => expect(document.querySelector('[data-automation-id]')).not.toBeNull()); return r; };

beforeEach(() => {
  localStorage.clear();
  useProjects.setState({ sessions: [{ id: 'A', name: 'Alpha', workingDir: '/a' }, { id: 'B', name: 'Beta', workingDir: '/b' }, { id: 'C', name: 'Gamma', workingDir: '/c' }] as any, activeId: null });
  useTabs.setState({ byProject: {}, activeTabId: null, tabSession: {} } as any);
  useAgentUI.setState({ editing: null, focused: false });
  vi.spyOn(api, 'agentsOverview').mockResolvedValue(ALL as any);
});
afterEach(() => vi.restoreAllMocks());

describe('<AllAutomationsView>', () => {
  it('lists every automation of every project, running first then the soonest next run, each with its project', async () => {
    await show(<AllAutomationsView onOpenAgent={() => {}} />);
    expect(names()).toEqual(['c1', 'b1', 'a1', 'a2']);
    const row = document.querySelector('[data-automation-id="b1"]') as HTMLElement;
    expect(row.textContent).toContain('Beta');
    expect(row.textContent).toContain('Failing');
    expect(row.textContent).toContain('Every 1h');
  });

  it('a run that waits for the owner says so, not "Running"', async () => {
    vi.spyOn(api, 'agentsOverview').mockResolvedValue(overview([{ projectId: 'A', projectName: 'Alpha', agents: [
      ag({ scheduleId: 'w', name: 'Waits', running: true, lastRunStatus: 'needs_input' }), ag({ scheduleId: 'r', name: 'Runs', running: true, lastRunStatus: 'working' }),
    ] }]) as any);
    await show(<AllAutomationsView onOpenAgent={() => {}} />);
    const row = (id: string) => (document.querySelector(`[data-automation-id="${id}"]`) as HTMLElement).textContent;
    expect(row('w')).toContain('Needs you');
    expect(row('w')).not.toContain('Running');
    expect(row('r')).toContain('Running');
  });

  it('a row opens the automation in its project', async () => {
    const open = vi.fn();
    await show(<AllAutomationsView onOpenAgent={open} />);
    fireEvent.click(screen.getByText('Hourly sync'));
    expect(open).toHaveBeenCalledWith('B', 'b1');
  });

  it('the search matches the name and the project', async () => {
    const { rerender } = await show(<AllAutomationsView onOpenAgent={() => {}} query="report" onQueryChange={() => {}} />);
    expect(names()).toEqual(['a2']);
    rerender(<AllAutomationsView onOpenAgent={() => {}} query="beta" onQueryChange={() => {}} />);
    expect(names()).toEqual(['b1']);
  });

  it('the project filter picks several projects, is remembered, and hides the project name for one project', async () => {
    const { unmount } = await show(<AllAutomationsView onOpenAgent={() => {}} />);
    openFilters(); openSection('Project');
    fireEvent.click(screen.getByRole('button', { name: 'Alpha' }));
    expect(names()).toEqual(['a1', 'a2']);
    expect((document.querySelector('[data-automation-id="a1"]') as HTMLElement).textContent).not.toContain('Alpha');
    fireEvent.click(screen.getByRole('button', { name: 'Beta' }));
    expect(names()).toEqual(['b1', 'a1', 'a2']);
    expect(screen.getByRole('button', { name: 'Alpha' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Beta' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: /^Project: Alpha, Beta/ })).toBeInTheDocument();
    unmount();
    await show(<AllAutomationsView onOpenAgent={() => {}} />);
    expect(names()).toEqual(['b1', 'a1', 'a2']);
    expect(screen.getByTestId('applied-filters')).toHaveTextContent('Alpha, Beta');
  });

  it('the Status filter: enabled, paused, failing, running, counted over the other filters', async () => {
    await show(<AllAutomationsView onOpenAgent={() => {}} />);
    openFilters();
    expect(screen.getByRole('button', { name: 'Paused' }).textContent).toContain('1');
    expect(screen.getByRole('button', { name: 'Enabled' }).textContent).toContain('3');
    fireEvent.click(screen.getByRole('button', { name: 'Failing' }));
    expect(names()).toEqual(['b1']);
    fireEvent.click(screen.getByRole('button', { name: 'Paused' }));
    expect(names()).toEqual(['a2']);
    fireEvent.click(screen.getByRole('button', { name: 'Running' }));
    expect(names()).toEqual(['c1']);
  });

  it('the trigger, harness, model and last-run filters', async () => {
    await show(<AllAutomationsView onOpenAgent={() => {}} />);
    openFilters();
    openSection('Trigger'); fireEvent.click(screen.getByRole('button', { name: 'Manual' }));
    expect(names()).toEqual(['a2']);
    fireEvent.click(screen.getByRole('button', { name: 'Any trigger' }));
    openSection('Harness'); fireEvent.click(screen.getByRole('button', { name: 'Codex' }));
    expect(names()).toEqual(['b1']);
    fireEvent.click(screen.getByRole('button', { name: 'All harnesses' }));
    openSection('Last run'); fireEvent.click(screen.getByRole('button', { name: 'Never ran' }));
    expect(names()).toEqual(['a2']);
    fireEvent.click(screen.getByRole('button', { name: 'Any result' }));
    openSection('Model'); fireEvent.click(screen.getByRole('button', { name: /Opus/ }));
    expect(names()).toEqual(['a1']);
  });

  it('Sort: name, newest, last run; the default is next run', async () => {
    await show(<AllAutomationsView onOpenAgent={() => {}} />);
    openFilters(); openSection('Sort');
    fireEvent.click(screen.getByRole('button', { name: 'Name' }));
    expect(names()).toEqual(['c1', 'b1', 'a1', 'a2']); // Docs, Hourly, Nightly, Weekly
    fireEvent.click(screen.getByRole('button', { name: 'Newest' }));
    expect(names()).toEqual(['a2', 'b1', 'a1', 'c1']);
    fireEvent.click(screen.getByRole('button', { name: 'Last run' }));
    expect(names()).toEqual(['b1', 'a1', 'c1', 'a2']); // never ran: by name, last
  });

  it('+ opens the new-automation dialog on the filtered project, else the most recent project', async () => {
    await show(<AllAutomationsView onOpenAgent={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'New automation' }));
    expect(useAgentUI.getState().editing).toEqual({ scheduleId: null, preset: 'A' });
    openFilters(); openSection('Project');
    fireEvent.click(screen.getByRole('button', { name: 'Beta' }));
    fireEvent.click(screen.getAllByRole('button', { name: 'New automation' })[0]);
    expect(useAgentUI.getState().editing).toEqual({ scheduleId: null, preset: 'B' });
  });

  it('empty: says so and offers a new automation', async () => {
    vi.mocked(api.agentsOverview).mockResolvedValue(overview([]) as any);
    render(<AllAutomationsView onOpenAgent={() => {}} />);
    expect(await screen.findByText('No automations yet.')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'New automation' }).length).toBeGreaterThan(0);
  });

  it('an older daemon (no trigger, model or last run) still lists, without those filters', async () => {
    const old = overview([{ projectId: 'A', projectName: 'Alpha', agents: [{ scheduleId: 'o1', name: 'Old one', provider: 'codex', enabled: true, nextRunAt: null, spendUsd: 0, runCount: 0, lastRunAt: null, running: false }] }]);
    vi.mocked(api.agentsOverview).mockResolvedValue(old as any);
    await show(<AllAutomationsView onOpenAgent={() => {}} />);
    openFilters();
    expect(screen.getByRole('button', { name: /^Project: / })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Harness: / })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Trigger: / })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Model: / })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Last run: / })).toBeNull();
  });

  it('reloads after a schedule or run event', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await show(<AllAutomationsView onOpenAgent={() => {}} />);
      const calls = vi.mocked(api.agentsOverview).mock.calls.length;
      act(() => { useAgents.getState().applyEvent({ type: 'agent:run-updated', run: { id: 'r', scheduleId: 'zz' } } as any); });
      await act(async () => { vi.advanceTimersByTime(300); });
      expect(vi.mocked(api.agentsOverview).mock.calls.length).toBe(calls + 1);
    } finally { vi.useRealTimers(); }
  });
});

describe('the helpers', () => {
  it('triggerOf reads the kind and the rule', () => {
    expect(triggerOf({ scheduleKind: 'one-shot', recurrenceRule: null })).toBe('manual');
    expect(triggerOf({ scheduleKind: 'recurring', recurrenceRule: hourly })).toBe('interval');
    expect(triggerOf({ scheduleKind: 'recurring', recurrenceRule: JSON.stringify({ type: 'cron', expr: '0 9 * * *' }) })).toBe('cron');
    expect(triggerOf({ scheduleKind: undefined, recurrenceRule: undefined })).toBeNull();
  });
  it('statusesOf: a failing automation is also enabled or paused', () => {
    expect(statusesOf(ag({ lastRunStatus: 'failed' }))).toEqual(['enabled', 'failing']);
    expect(statusesOf(ag({ enabled: false, running: true }))).toEqual(['running', 'paused']);
  });
  it('timeUntil', () => {
    const now = Date.parse('2026-11-28T00:00:00Z');
    expect(timeUntil('2026-11-28T00:30:00Z', now)).toBe('in 30m');
    expect(timeUntil('2026-11-28T05:00:00Z', now)).toBe('in 5h');
    expect(timeUntil('2026-12-05T00:00:00Z', now)).toBe('in 7d');
    expect(timeUntil('2026-11-27T00:00:00Z', now)).toBe('due');
  });
  it('sortAutomations puts the automations without a next run last', () => {
    const out = sortAutomations([ag({ scheduleId: 'n', name: 'n' }), ag({ scheduleId: 's', name: 's', nextRunAt: '2026-12-01T00:00:00Z' })], 'next');
    expect(out.map((a) => a.scheduleId)).toEqual(['s', 'n']);
  });
});
