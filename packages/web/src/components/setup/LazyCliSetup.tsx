import { lazy, Suspense, type ComponentProps } from 'react';
import type { CliInstall as CliInstallImpl } from './CliInstall';
import type { CliAppSignIn as CliAppSignInImpl } from './CliAppSignIn';

// The install and sign-in controls show only when an agent CLI is missing or signed out, so their
// code is not in the first load (bundle budgets, 4.16.0). The New Thread window, Settings and the
// signed-out card import these; the setup wizard is lazy already and imports the controls directly.
const Install = lazy(() => import('./CliInstall').then((m) => ({ default: m.CliInstall })));
const SignIn = lazy(() => import('./CliAppSignIn').then((m) => ({ default: m.CliAppSignIn })));

export function CliInstall(props: ComponentProps<typeof CliInstallImpl>) {
  return <Suspense fallback={null}><Install {...props} /></Suspense>;
}

export function CliAppSignIn(props: ComponentProps<typeof CliAppSignInImpl>) {
  return <Suspense fallback={null}><SignIn {...props} /></Suspense>;
}
