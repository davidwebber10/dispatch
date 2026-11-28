import { lazy, Suspense, useEffect, type ComponentProps } from 'react';

// The tool-call toggle (ToolCallsToggle.tsx) in its own chunk: the thread menu is part of the first paint, and
// the toggle's icons are not needed until a menu opens. `preloadToolCallsToggle` fetches it once the page is up.
const load = () => import('./ToolCallsToggle');
export const preloadToolCallsToggle = (): void => { void load().catch(() => {}); };
const Row = lazy(() => load().then((m) => ({ default: m.ToolCallsMenuRow })));
const Button = lazy(() => load().then((m) => ({ default: m.ToolCallsButton })));
const Render = lazy(() => load().then((m) => ({ default: m.ToolCallsRender })));
const Gallery = lazy(() => load().then((m) => ({ default: m.ToolCallsIconGallery })));

/** Fetch the chunk after mount, so the first open of a menu draws the row at once. */
export function usePreloadToolCallsToggle(): void {
  useEffect(() => { const t = setTimeout(preloadToolCallsToggle, 1500); return () => clearTimeout(t); }, []);
}

type RowProps = ComponentProps<typeof import('./ToolCallsToggle').ToolCallsMenuRow>;
type ButtonProps = ComponentProps<typeof import('./ToolCallsToggle').ToolCallsButton>;
type RenderProps = ComponentProps<typeof import('./ToolCallsToggle').ToolCallsRender>;

export const ToolCallsMenuRow = (p: RowProps) => <Suspense fallback={null}><Row {...p} /></Suspense>;
export const ToolCallsButton = (p: ButtonProps) => <Suspense fallback={null}><Button {...p} /></Suspense>;
export const ToolCallsRender = (p: RenderProps) => <Suspense fallback={null}><Render {...p} /></Suspense>;
export const ToolCallsIconGallery = () => <Suspense fallback={null}><Gallery /></Suspense>;
/** Settings shows the icon gallery only when the page has `?toggleIcon=` (a choice still open). */
export function hasToggleIconParam(): boolean {
  try { return new URLSearchParams(window.location.search).has('toggleIcon'); } catch { return false; }
}
