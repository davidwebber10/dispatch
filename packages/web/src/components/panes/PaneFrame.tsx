import { useEffect, useRef, useState } from 'react';
import { ArrowsSplit, DotsSixVertical } from '@phosphor-icons/react';
import { useTabs } from '../../stores/tabs';
import { lookupTerminal, useTerminalLabel } from '../../stores/tabsSelectors';
import { ThreadMenu, type ThreadMenuAt } from '../sidebar/ThreadMenu';
import { TabHost } from '../tabs/LazyTabHost';
import { fontVar } from '../../lib/fontSize';

/** True on a screen without hover (a tablet): no tooltip shows there, so the title bar is taller and Ungroup says its name. */
const noHover = () => { try { return !!window.matchMedia?.('(hover: none)').matches; } catch { return false; } };

/** One pane inside a grouped view: a title bar (grip, label, Ungroup) over the tab's content (<TabHost/>).
 *  The grip's pointerdown fires onMoveStart so a parent can run the reorganize-drag. Ungroup (owner,
 *  2026-12-30, in place of the X) fires onUngroup: the thread leaves the group and stays open in its own tab.
 *  A right-click on the title bar, or Enter on the label, opens the thread's own options menu (ThreadMenu).
 *
 *  A click anywhere in the pane, or the keyboard focus entering it, makes its thread the current one
 *  (useTabs.activeTabId); the pane that holds the current thread has a faint accent frame and title bar. */
export function PaneFrame({ tabId, onUngroup, onMoveStart }: {
  tabId: string;
  onUngroup: () => void;
  /** Called on grip pointerdown — the pointer event is forwarded for drag tracking. */
  onMoveStart?: (e: React.PointerEvent) => void;
}) {
  // The label only (W1-F): a status event, for this thread or any other, does not render the pane frame.
  const label = useTerminalLabel(tabId) ?? 'tab';

  const active = useTabs((s) => s.activeTabId === tabId);
  const root = useRef<HTMLDivElement>(null);
  const bar = useRef<HTMLDivElement>(null);
  const ungroupBtn = useRef<HTMLButtonElement>(null);
  const [touch] = useState(noHover);
  const [menuAt, setMenuAt] = useState<ThreadMenuAt | null>(null);
  const openMenu = (x: number, y: number) => {
    const tab = lookupTerminal(useTabs.getState().byProject, tabId);
    const r = bar.current!.getBoundingClientRect();
    if (tab) setMenuAt({ tab, x: x || r.left + 24, y: y || r.bottom }); // no pointer (a menu key): under the title
  };
  const activate = (target: EventTarget | null, press: boolean) => {
    const el = target as Node | null;
    if (ungroupBtn.current?.contains(el)) return; // to take a pane out does not first select it
    // A press on the title bar, which holds nothing to type in: the thread's own composer or terminal takes the
    // focus, as on a tab click. Not when the keyboard walks through the bar, or for a right-click (the menu has it).
    if (press && bar.current?.contains(el)) { if (!active) useTabs.getState().setActiveTab(tabId); } else useTabs.getState().activatePane(tabId);
  };
  // A click inside an iframe (a browser tab) sends no event to this document: the window loses the focus to the frame.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onBlur = () => {
      timer = setTimeout(() => {
        const el = document.activeElement;
        if (el?.tagName === 'IFRAME' && root.current?.contains(el)) useTabs.getState().activatePane(tabId);
      }, 0);
    };
    window.addEventListener('blur', onBlur);
    return () => { window.removeEventListener('blur', onBlur); clearTimeout(timer); };
  }, [tabId]);

  const iconBtn: React.CSSProperties = {
    display: 'flex', alignItems: 'center', justifyContent: 'center',
    width: 22, height: 22, flexShrink: 0, padding: 0,
    background: 'none', border: 'none', borderRadius: 'var(--radius-xs)',
    color: 'var(--color-text-tertiary)',
  };

  return (
    <>
    <div
      ref={root} data-testid="pane-frame" data-pane-id={tabId} data-active={active || undefined}
      onPointerDownCapture={(e) => activate(e.target, e.button !== 2 && !e.ctrlKey)} onFocusCapture={(e) => activate(e.target, false)}
      style={{ position: 'relative', display: 'flex', flexDirection: 'column', flex: 1, minWidth: 0, minHeight: 0, overflow: 'hidden' }}
    >
      {/* The active pane's frame: drawn over the content, so it takes no space and nothing moves. */}
      <div aria-hidden style={{ position: 'absolute', inset: 0, zIndex: 20, pointerEvents: 'none', boxShadow: `inset 0 0 0 1px color-mix(in srgb, var(--color-accent) ${active ? 45 : 0}%, transparent)`, transition: 'box-shadow .12s ease' }} />
      <div
        ref={bar} onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); openMenu(e.clientX, e.clientY); }}
        style={{
          display: 'flex', alignItems: 'center', gap: 6, height: touch ? 40 : 30, flexShrink: 0,
          padding: '0 6px 0 3px', background: active ? 'color-mix(in srgb, var(--color-accent) 9%, var(--color-pane))' : 'var(--color-pane)', transition: 'background .12s ease', borderBottom: '1px solid var(--color-border)',
        }}
      >
        <button
          onPointerDown={(e) => { e.preventDefault(); onMoveStart?.(e); }}
          title="Move pane"
          style={{ ...iconBtn, cursor: 'grab', touchAction: 'none' }}
        >
          <DotsSixVertical size={15} weight="bold" />
        </button>
        {/* A mouse click selects the pane; Enter, Space and a screen reader (a click with no detail) open the menu. */}
        <button
          type="button" aria-haspopup="menu" onClick={(e) => { if (e.detail === 0) openMenu(0, 0); }}
          style={{ flex: 1, minWidth: 0, alignSelf: 'stretch', padding: 0, textAlign: 'left', background: 'none', border: 'none', cursor: 'default', fontFamily: 'inherit', fontSize: fontVar(12), color: 'var(--color-text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
        >
          {label}
        </button>
        <button ref={ungroupBtn} type="button" onClick={onUngroup} aria-label="Ungroup window" title="Ungroup: keep this thread open in its own tab"
          style={{ ...iconBtn, cursor: 'pointer', ...(touch ? { width: 'auto', height: 36, padding: '0 8px', gap: 6, fontSize: fontVar(13), color: 'var(--color-text-secondary)' } : {}) }}>
          <ArrowsSplit size={touch ? 17 : 15} />{touch && 'Ungroup'}
        </button>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minWidth: 0, minHeight: 0, overflow: 'hidden' }}>
        <TabHost terminalId={tabId} />
      </div>
    </div>
    {/* Beside the pane, not in it: React sends a portal's focus and pointer events to its parents, and a choice in the menu is not a click in the pane. */}
    <ThreadMenu at={menuAt} onClose={() => setMenuAt(null)} onBranched={(t) => useTabs.getState().setActiveTab(t.id)} />
    </>
  );
}
