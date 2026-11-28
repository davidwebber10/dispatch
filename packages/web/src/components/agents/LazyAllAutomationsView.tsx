import { lazy, Suspense, type ComponentProps } from 'react';
import { Spinner } from '../common/Spinner';

/**
 * The Automations list, loaded when it first shows (2026-11-28): it is a choice of the Projects
 * switch, not the first screen, so its code stays off the first-paint path (scripts/check-bundle.mjs).
 */
const View = lazy(() => import('./AllAutomationsView').then((m) => ({ default: m.AllAutomationsView })));

export function AllAutomationsView(props: ComponentProps<typeof View>) {
  return (
    <Suspense fallback={<div style={{ flex: 1, display: 'flex', justifyContent: 'center', padding: 40 }}><Spinner size={24} /></div>}>
      <View {...props} />
    </Suspense>
  );
}
