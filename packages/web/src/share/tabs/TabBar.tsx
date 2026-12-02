import type { TabInfo } from '../protocol';
import { TabIconOf } from './icons';

/** The id of the transcript's own tab. */
export const THREAD_TAB = 'thread';

/**
 * The tabs under the header: the thread first, then each tab the owner turned on, with its count. On a phone the
 * strip scrolls sideways inside itself; the page never does.
 */
export function TabBar({ tabs, counts, active, onPick }: { tabs: TabInfo[]; counts: Record<string, number>; active: string; onPick: (id: string) => void }) {
  const all: { id: string; label: string; icon: TabInfo['icon'] | 'thread'; hint?: string }[] = [{ id: THREAD_TAB, label: 'Thread', icon: 'thread' }, ...tabs];
  return (
    <div className="share-tabs" role="tablist" aria-label="Views">
      {all.map((t) => {
        const on = t.id === active;
        const n = counts[t.id];
        return (
          <button key={t.id} type="button" role="tab" aria-selected={on} data-tab={t.id} title={t.hint}
            className={`share-tabs__tab${on ? ' share-tabs__tab--on' : ''}`} onClick={() => onPick(t.id)}>
            <TabIconOf name={t.icon} />
            <span>{t.label}</span>
            {n !== undefined && n > 0 && <span className="share-tabs__count">{n}</span>}
          </button>
        );
      })}
    </div>
  );
}
