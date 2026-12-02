import { useEffect, useState } from 'react';
import { dispatchDark } from '../themes/dispatchDark';
import { dispatchLight } from '../themes/dispatchLight';
import { cssVarName, resolveTokens, termVarName, type Theme, type TerminalPalette, type TokenName } from '../themes/types';

// The viewer follows the device: Dispatch Dark or Dispatch Light, the app's own two themes, written
// as the same CSS variables (theme.css) the app uses. No settings, no stores.

const QUERY = '(prefers-color-scheme: dark)';

function prefersDark(): boolean {
  try { return typeof window.matchMedia !== 'function' || window.matchMedia(QUERY).matches; } catch { return true; }
}

export function themeForDevice(): Theme { return prefersDark() ? dispatchDark : dispatchLight; }

export function applyViewerTheme(theme: Theme): void {
  const root = document.documentElement;
  for (const [k, v] of Object.entries(resolveTokens(theme))) root.style.setProperty(cssVarName(k as TokenName), v);
  for (const [k, v] of Object.entries(theme.terminal)) root.style.setProperty(termVarName(k as keyof TerminalPalette), v);
  root.style.colorScheme = theme.kind;
  root.dataset.theme = theme.id;
  const meta = document.querySelector('meta[name="theme-color"]');
  meta?.setAttribute('content', resolveTokens(theme).base);
}

/** The theme on screen; follows the device's light/dark setting live. */
export function useViewerTheme(): Theme {
  const [theme, setTheme] = useState(themeForDevice);
  useEffect(() => {
    applyViewerTheme(theme);
  }, [theme]);
  useEffect(() => {
    let mq: MediaQueryList | null = null;
    try { mq = typeof window.matchMedia === 'function' ? window.matchMedia(QUERY) : null; } catch { mq = null; }
    if (!mq || typeof mq.addEventListener !== 'function') return;
    const on = () => setTheme(themeForDevice());
    mq.addEventListener('change', on);
    return () => mq?.removeEventListener('change', on);
  }, []);
  return theme;
}
