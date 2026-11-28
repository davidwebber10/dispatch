import { lazy, Suspense, useEffect, type ComponentProps } from 'react';

// The tool-call toggle (ToolCallsToggle.tsx) in its own chunk: the thread menu is part of the first paint, and
// the toggle's icons are not needed until a menu opens. (The header button and the icon gallery load it in their
// own views: WorkerLightbox, AppearanceSection.) `preloadToolCallsToggle` fetches it once the page is up.
const load = () => import('./ToolCallsToggle');
export const preloadToolCallsToggle = (): void => { void load().catch(() => {}); };
const Render = lazy(() => load().then((m) => ({ default: m.ToolCallsRender })));

/** Fetch the chunk after mount, so the first open of a menu draws the row at once. */
export function usePreloadToolCallsToggle(): void {
  useEffect(() => { const t = setTimeout(preloadToolCallsToggle, 1500); return () => clearTimeout(t); }, []);
}

type RenderProps = ComponentProps<typeof import('./ToolCallsToggle').ToolCallsRender>;

export const ToolCallsRender = (p: RenderProps) => <Suspense fallback={null}><Render {...p} /></Suspense>;
/**
 * The `?toggleIcon=` letter (a choice still open), read once when the app loads and kept for the tab: the phone
 * shell rewrites the address and drops the query, so a later read of the address would lose it.
 */
const TOGGLE_ICON_KEY = 'dispatch:toggleIcon';
const toggleIcon: string | null = (() => {
  try {
    const v = new URLSearchParams(window.location.search).get('toggleIcon');
    if (v !== null) sessionStorage.setItem(TOGGLE_ICON_KEY, v);
    return v ?? sessionStorage.getItem(TOGGLE_ICON_KEY);
  } catch { return null; }
})();
export const toggleIconRaw = (): string | null => toggleIcon;
/** Settings shows the icon gallery only when the page has `?toggleIcon=`. */
export const hasToggleIconParam = (): boolean => toggleIcon !== null;
