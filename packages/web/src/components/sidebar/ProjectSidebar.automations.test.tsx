import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { vi, beforeEach, afterEach, it, expect } from 'vitest';
import { ProjectSidebar } from './ProjectSidebar';
import { useProjects } from '../../stores/projects';
import { useTabs } from '../../stores/tabs';
import { useProjectsView } from '../../stores/projectsView';
import { useAgentUI } from '../../stores/agentUI';
import { api } from '../../api/client';

// Owner, 2026-11-28: "On DT ... add automations as an option in the Projects Threads toggle. As third option."

beforeEach(() => {
  localStorage.clear();
  useProjectsView.setState({ view: 'projects' });
  useProjects.setState({ sessions: [{ id: 's1', name: 'alpha', workingDir: '/a' }, { id: 's2', name: 'beta', workingDir: '/b' }] as any, activeId: null });
  useTabs.setState({ byProject: { s1: [], s2: [] }, activeTabId: null, tabSession: {} } as any);
  useAgentUI.setState({ editing: null, focused: false });
  vi.spyOn(api, 'listTerminals').mockResolvedValue([]);
  vi.spyOn(api, 'listArchivedTerminals').mockResolvedValue([]);
  vi.spyOn(api, 'agentsOverview').mockResolvedValue({ totalSpendUsd: 0, totalRuns: 0, runningCount: 0, agentCount: 1,
    projects: [{ projectId: 's2', projectName: 'beta', spendUsd: 0, runningCount: 0, agents: [{ scheduleId: 'g1', name: 'Nightly', provider: 'codex', enabled: true, nextRunAt: null, spendUsd: 0, runCount: 0, lastRunAt: null, running: false, scheduleKind: 'recurring', recurrenceRule: '{"type":"daily","time":"09:00"}', lastRunStatus: null, lastRunModel: null }] }] } as any);
});
afterEach(() => vi.restoreAllMocks());

it('the switch has Projects, Threads and Automations; Automations lists every project\'s automations with search, icon-only Filters and +', async () => {
  const onSelectAgent = vi.fn();
  render(<ProjectSidebar onSelectTab={() => {}} onSelectAgent={onSelectAgent} />);
  const tabs = within(screen.getByRole('tablist', { name: 'Projects view' })).getAllByRole('tab');
  expect(tabs.map((t) => t.textContent)).toEqual(['Projects', 'Threads', 'Automations']);
  fireEvent.click(tabs[2]);
  expect(useProjectsView.getState().view).toBe('automations');
  expect(tabs[2]).toHaveAttribute('aria-selected', 'true');
  const row = await screen.findByTestId('sidebar-search-row');
  expect(within(row).getByPlaceholderText('Search automations')).toBeInTheDocument();
  const filters = within(row).getByRole('button', { name: 'Filters' });
  expect(filters.textContent).toBe('');   // the icon alone, as on Threads
  expect(within(row).getByRole('button', { name: 'New automation' })).toBeInTheDocument();
  await waitFor(() => expect(screen.getByText('Nightly')).toBeInTheDocument());
  fireEvent.click(screen.getByText('Nightly'));
  expect(useProjects.getState().activeId).toBe('s2');
  expect(onSelectAgent).toHaveBeenCalledWith('g1');
  fireEvent.click(within(row).getByRole('button', { name: 'New automation' }));
  expect(useAgentUI.getState().editing?.preset).toBeTruthy();
});
