import { useState, type ReactNode } from 'react';
import type { TabInfo } from '../protocol';
import { TabIconOf } from './icons';

/**
 * The right column on a desktop (owner, 2026-12-02: "inbox and files should be a right column. Thread is always
 * main in the middle"). The tabs the owner turned on, one at a time; with two or more, a small switch on top
 * picks one. With none, nothing: the thread takes the width. A phone keeps the tab bar (TabBar.tsx).
 */
export function SideColumn({ tabs, counts, render }: { tabs: TabInfo[]; counts: Record<string, number>; render: (id: string) => ReactNode }) {
  const [picked, setPicked] = useState<string | null>(null);
  if (!tabs.length) return null;
  // The owner turned the picked tab off: the first one that is on.
  const active = tabs.find((t) => t.id === picked) ?? tabs[0];
  return (
    <aside className="share-side" aria-label={tabs.map((t) => t.label).join(' and ')}>
      {tabs.length > 1 && (
        <div className="share-side__switch" role="radiogroup" aria-label="Show">
          {tabs.map((t) => {
            const on = t.id === active.id;
            const n = counts[t.id];
            return (
              <button key={t.id} type="button" role="radio" aria-checked={on} data-tab={t.id} title={t.hint}
                className={`share-side__opt${on ? ' share-side__opt--on' : ''}`} onClick={() => setPicked(t.id)}>
                <TabIconOf name={t.icon} size={14} />
                <span>{t.label}</span>
                {n !== undefined && n > 0 && <span className="share-tabs__count">{n}</span>}
              </button>
            );
          })}
        </div>
      )}
      <div className="share-side__panel" role="region" aria-label={active.label}>
        {tabs.length === 1 && <div className="share-side__title"><TabIconOf name={active.icon} size={14} /><span>{active.label}</span></div>}
        {active.hint && <p className="share-tab-panel__hint">{active.hint}</p>}
        {render(active.id)}
      </div>
    </aside>
  );
}
