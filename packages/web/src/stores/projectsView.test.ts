import { it, expect, beforeEach, vi } from 'vitest';

// The Projects switch has a third choice, Automations (2026-11-28), remembered per device like the others.
beforeEach(() => { localStorage.clear(); vi.resetModules(); });

it('reads a remembered Automations, and anything unknown as Projects', async () => {
  localStorage.setItem('dispatch:projectsView', 'automations');
  expect((await import('./projectsView')).useProjectsView.getState().view).toBe('automations');
  vi.resetModules();
  localStorage.setItem('dispatch:projectsView', 'bogus');
  expect((await import('./projectsView')).useProjectsView.getState().view).toBe('projects');
});

it('lists the three choices in order and saves a pick', async () => {
  const m = await import('./projectsView');
  expect(m.shownProjectsViews().map(([k]) => k)).toEqual(['projects', 'threads', 'automations']);
  m.useProjectsView.getState().setView('automations');
  expect(localStorage.getItem('dispatch:projectsView')).toBe('automations');
});
