import { useEffect, useRef } from 'react';
import { DotsSixVertical, X } from '@phosphor-icons/react';
import { useTabs } from '../../stores/tabs';
import { useTerminalLabel } from '../../stores/tabsSelectors';
import { TabHost } from '../tabs/LazyTabHost';
import { fontVar } from '../../lib/fontSize';

/** One pane inside a grouped view: a 30px title bar (label + grip + close) over
 *  the tab's content (<TabHost/>). The grip's pointerdown fires onMoveStart so a
 *  parent can run the reorganize-drag; the X fires onClose.
 *
 *  A click anywhere in the pane, or the keyboard focus entering it, makes its thread the current one
 *  (useTabs.activeTabId); the pane that holds the current thread has a faint accent frame and title bar. */
export function PaneFrame({ tabId, onClose, onMoveStart }: {
  tabId: string;
  onClose: () => void;
  /** Called on grip pointerdown — the pointer event is forwarded for drag tracking. */
  onMoveStart?: (e: React.PointerEvent) => void;
}) {
  // The label only (W1-F): a status event, for this thread or any other, does not render the pane frame.
  const label = useTerminalLabel(tabId) ?? 'tab';

  const active = useTabs((s) => s.activeTabId === tabId);
  const root = useRef<HTMLDivElement>(null);
  const bar = useRef<HTMLDivElement>(null);
  const closeBtn = useRef<HTMLButtonElement>(null);
  const activate = (target: EventTarget | null) => {
    const el = target as Node | null;
    if (closeBtn.current?.contains(el)) return; // closing a pane does not first select it
    // The title bar holds nothing to type in: the thread's own composer or terminal takes the focus, as on a tab click.
    if (bar.current?.contains(el)) { if (!active) useTabs.getState().setActiveTab(tabId); } else useTabs.getState().activatePane(tabId);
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
    <div
      ref={root} data-testid="pane-frame" data-pane-id={tabId} data-active={active || undefined}
      onPointerDownCapture={(e) => activate(e.target)} onFocusCapture={(e) => activate(e.target)}
      style={{ position: 'relative', display: 'flex', flexDirection: 'column', flex: 1, minWidth: 0, minHeight: 0, overflow: 'hidden' }}
    >
      {/* The active pane's frame: drawn over the content, so it takes no space and nothing moves. */}
      <div aria-hidden style={{ position: 'absolute', inset: 0, zIndex: 20, pointerEvents: 'none', boxShadow: `inset 0 0 0 1px color-mix(in srgb, var(--color-accent) ${active ? 45 : 0}%, transparent)`, transition: 'box-shadow .12s ease' }} />
      <div
        ref={bar}
        style={{
          display: 'flex', alignItems: 'center', gap: 6, height: 30, flexShrink: 0,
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
        <span
          style={{ flex: 1, minWidth: 0, fontSize: fontVar(12), color: 'var(--color-text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
        >
          {label}
        </span>
        <button ref={closeBtn} onClick={onClose} title="Close pane" style={{ ...iconBtn, cursor: 'pointer' }}>
          <X size={13} weight="bold" />
        </button>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minWidth: 0, minHeight: 0, overflow: 'hidden' }}>
        <TabHost terminalId={tabId} />
      </div>
    </div>
  );
}
