// The viewer's share tabs, folded from the room's frames (a pure reducer next to the page's own, state.ts).
// A tab shows only while the link's config has it on AND the owner sent its label; a config without it
// removes the tab and its cards at once. Every frame field is checked again here (protocol.ts cleaners).
import { cleanCards, cleanFilesAnswer, cleanTabs, type Card, type FilesAnswer, type TabInfo } from '../protocol';
import type { ShareAction } from '../state';

export interface TabsState {
  /** The tab ids the link's config has on. */
  on: string[];
  /** The labels the owner sent, for tabs that are on. */
  infos: TabInfo[];
  /** Each plugin tab's cards (oldest first, as sent). */
  cards: Record<string, Card[]>;
  /** Files answers by request id (the newest few). */
  files: Record<string, FilesAnswer>;
}

export const initialTabs: TabsState = { on: [], infos: [], cards: {}, files: {} };
const FILES_KEPT = 20;

function withOn(s: TabsState, on: string[]): TabsState {
  const cards: Record<string, Card[]> = {};
  for (const [id, c] of Object.entries(s.cards)) if (on.includes(id)) cards[id] = c;
  return { ...s, on, infos: s.infos.filter((t) => on.includes(t.id)), cards, files: on.includes('files') ? s.files : {} };
}

export function tabsReducer(s: TabsState, a: ShareAction): TabsState {
  if (a.type === 'ended') return initialTabs;
  if (a.type !== 'frame') return s;
  const f = a.frame;
  switch (f.t) {
    case 'hello':
    case 'config': {
      const on = Array.isArray(f.config?.tabs) ? f.config.tabs.filter((x): x is string => typeof x === 'string') : [];
      return withOn(s, on);
    }
    case 'tabs':
      return { ...s, infos: cleanTabs(f.tabs, s.on) };
    case 'tab':
      if (typeof f.tab !== 'string' || !s.on.includes(f.tab) || f.tab === 'files') return s;
      return { ...s, cards: { ...s.cards, [f.tab]: cleanCards(f.cards) } };
    case 'files-res': {
      const ans = cleanFilesAnswer(f);
      if (!ans || !s.on.includes('files')) return s;
      const keys = Object.keys(s.files);
      const files: Record<string, FilesAnswer> = {};
      for (const k of keys.slice(Math.max(0, keys.length - (FILES_KEPT - 1)))) files[k] = s.files[k];
      files[ans.rid] = ans;
      return { ...s, files };
    }
    case 'ended':
      return initialTabs;
    default:
      return s;
  }
}

/** The tabs to draw, in the owner's order. */
export function visibleTabs(s: TabsState): TabInfo[] {
  return s.infos.filter((t) => s.on.includes(t.id));
}
