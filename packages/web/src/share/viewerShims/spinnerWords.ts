import type { SpinnerVerbs } from '../../api/types';

// Viewer shim of stores/spinnerWords.ts (see map.ts): the owner's chosen working words are a daemon
// setting; the viewer's "Working…" indicator uses the default words.
const VIEWER_WORDS = { verbs: null as SpinnerVerbs | null };
type ViewerWords = typeof VIEWER_WORDS;

export function useSpinnerWords<T>(select: (s: ViewerWords) => T): T {
  return select(VIEWER_WORDS);
}
useSpinnerWords.getState = (): ViewerWords => VIEWER_WORDS;
