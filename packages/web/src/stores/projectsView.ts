import { create } from 'zustand';
import { can } from '../lib/profile';

/**
 * Projects ⇄ Threads (2026-11-07): the phone's switch, now on the desktop too, above the search line
 * of the left panel. One choice per device; the rail's first item and the phone's first tab are
 * named after it. Threads lists every thread of every project, last active first.
 */
export type ProjectsViewKind = 'projects' | 'threads' | 'automations';
/** The switch's three choices, in order (Automations: owner, 2026-11-28, every automation of every project). */
export const PROJECTS_VIEWS: readonly (readonly [ProjectsViewKind, string])[] = [['projects', 'Projects'], ['threads', 'Threads'], ['automations', 'Automations']];
const KEY = 'dispatch:projectsView';
const OLD_KEY = 'dispatch:mobileProjectsView';
const read = (): ProjectsViewKind => {
  try {
    const v = localStorage.getItem(KEY) ?? localStorage.getItem(OLD_KEY);
    return v === 'threads' || v === 'automations' ? v : 'projects';
  } catch { return 'projects'; }
};

export const useProjectsView = create<{ view: ProjectsViewKind; setView(v: ProjectsViewKind): void }>((set) => ({
  view: read(),
  setView: (view) => { try { localStorage.setItem(KEY, view); } catch { /* ignore */ } set({ view }); },
}));

/** The choices a profile shows: Automations only where the profile has automations. */
export const shownProjectsViews = () => PROJECTS_VIEWS.filter(([k]) => k !== 'automations' || can('automations'));
/** The view to show: a remembered Automations on a profile without automations shows Projects. */
export const useShownProjectsView = (): ProjectsViewKind => useProjectsView((s) => (s.view === 'automations' && !can('automations') ? 'projects' : s.view));
