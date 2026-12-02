// Viewer shim of components/endless/ClaudeLogin.tsx (see map.ts): signing the owner's daemon in to
// Claude is an owner action; the viewer page draws nothing for it.
export function isClaudeAuthError(_text: string): boolean {
  return false;
}

export function plainLoginError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function ClaudeLogin(_props: { onDone?: () => void; start?: unknown; buttonLabel?: string; autoStart?: boolean; offerSaved?: boolean }) {
  return null;
}
