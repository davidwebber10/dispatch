import { Folders, Rows, Timer } from '@phosphor-icons/react';

/**
 * The icons for the two lists, shared by the desktop rail and the phone tab bar so the two
 * cannot drift apart (2026-11-07: the rail drew Threads as Rows, the phone as TerminalWindow).
 * Owner 2026-11-27: Threads is the stacked-rows icon everywhere, the phone tab bar included.
 */
export const PROJECTS_ICON = Folders;
export const THREADS_ICON = Rows;
/**
 * Automations (2026-11-28): the Timer the rail's Automations item already used. It reads as "runs
 * on a schedule" and is unlike Rows (Threads) and TreeStructure (a thread an agent started).
 */
export const AUTOMATIONS_ICON = Timer;
/** The icon of a Projects-switch choice. */
export const viewIcon = (v: 'projects' | 'threads' | 'automations') => (v === 'threads' ? THREADS_ICON : v === 'automations' ? AUTOMATIONS_ICON : PROJECTS_ICON);
