// Overseer view — worker lightbox (spec product refinement, 2026-06-29).
//
// Clicking a managed thread (a thread chip, a Need's "Open" action, or a board card) opens
// this modal, which renders that thread on ITS OWN surface — structured threads as the chat
// View, CLI threads as the transcript or the terminal — so the user can monitor at the
// thread level and interject mid-work. Reads workerLightboxId + closeWorkerLightbox from the
// store; titled from the terminal's live label/type. Returns null when nothing is open.
//
// Header is responsive: DESKTOP packs the detail block + per-agent controls + close into
// one row. MOBILE stacks them — the detail block (name/summary/meta) gets a full-width row
// of its own (the single row starved it to an ellipsis), with the actions wrapping onto a
// compact row below.

import { ChatView } from '../../tabs/chat/ChatView';
import { TerminalTab } from '../../tabs/LazyTerminalTab';
import { isStructured } from '../../tabs/TabHost';
import { useTabs, findTerminal } from '../../../stores/tabs';
import { useIsMobile } from '../../../hooks/useIsMobile';
import { Icon } from '../atoms';
import { AgentDetailHeader } from './AgentDetailHeader';
import { InterruptButton, StopButton, ArchiveButton } from './AutonomyControls';
import { useOverseer } from '../store';
import { fontVar } from '../../../lib/fontSize';
import { lazy, Suspense, type ReactNode } from 'react';
// The tool-call toggle's own chunk (ToolCallsToggleLazy.tsx says why).
const ToolCallsButton = lazy(() => import('../../tabs/chat/ToolCallsToggle').then((m) => ({ default: m.ToolCallsButton })));

/**
 * Another thing to show in this same window (a thread's subagent, opened from its Pretty view's
 * subagents pill): its title block, its controls and its body, and how it closes. When given, the
 * window shows it in place of the store's thread.
 */
export interface LightboxContent {
  /** The title block; `nameSize` is the phone's larger name. */
  detail: (nameSize?: number) => ReactNode;
  actions: ReactNode;
  body: ReactNode;
  onClose: () => void;
}

export function WorkerLightbox({ onOpenFull, content }: { onOpenFull?: (terminalId: string) => void; content?: LightboxContent | null } = {}) {
  const storeId = useOverseer((s) => s.workerLightboxId);
  const storeClose = useOverseer((s) => s.closeWorkerLightbox);
  // A window with its own content ignores the store (another window may show the store's thread).
  const workerLightboxId = content === undefined ? storeId : null;
  const isMobile = useIsMobile();
  // Which surface this thread actually renders as. Hooks must run unconditionally, so
  // resolve before the early return below.
  const tab = useTabs((s) => (workerLightboxId ? findTerminal(s.byProject, workerLightboxId) : undefined));

  if (content) return <LightboxFrame isMobile={isMobile} close={content.onClose} detail={content.detail} actions={content.actions} body={content.body} />;
  if (!workerLightboxId) return null;
  const close = storeClose;

  // Per-agent controls — graceful interrupt, stop, archive. (The Supervised/Auto autonomy dial
  // was dropped: agents run fine without it and it only crowded the header.) Shared verbatim by
  // both header layouts (only one renders at a time).
  const actions = (
    <>
      {onOpenFull && (
        <button type="button" onClick={() => onOpenFull(workerLightboxId)}
          style={{ height: 26, padding: '0 9px', borderRadius: 'var(--radius-sm)', background: 'transparent', border: '1px solid var(--border)', color: 'var(--ts)', font: `500 ${fontVar(11.5)} var(--font-sans)`, cursor: 'pointer', whiteSpace: 'nowrap' }}>
          Open in Threads
        </button>
      )}
      {(!tab || isStructured(tab)) && <Suspense fallback={null}><ToolCallsButton threadId={workerLightboxId} style={{ borderColor: 'var(--border)', color: 'var(--ts)' }} /></Suspense>}
      <InterruptButton terminalId={workerLightboxId} scheme="scoped" />
      <StopButton terminalId={workerLightboxId} scheme="scoped" />
      <ArchiveButton terminalId={workerLightboxId} scheme="scoped" onArchived={close} />
    </>
  );

  return (
    <LightboxFrame
      isMobile={isMobile}
      close={close}
      detail={(nameSize) => <AgentDetailHeader terminalId={workerLightboxId} nameSize={nameSize} />}
      actions={actions}
      body={/* Render the thread on ITS OWN surface, mirroring TabHost. This lightbox was built
            for Overseer agents, which are always structured — so it hard-rendered ChatView.
            The board opens ANY thread through it, including PTY/CLI ones, which render as the
            real terminal (a PTY thread has no structured session behind ChatView — it would
            open to an empty chat). Switch to Pretty for a rendered chat. */
        !tab || isStructured(tab)
          ? <ChatView terminalId={workerLightboxId} />
          : <TerminalTab terminalId={workerLightboxId} />}
    />
  );
}

/** The window itself: the dimmed backdrop, the card, the header (one row on the desktop, stacked on a phone) and the body. */
function LightboxFrame({ isMobile, close, detail, actions, body }: { isMobile: boolean; close: () => void; detail: (nameSize?: number) => ReactNode; actions: ReactNode; body: ReactNode }) {
  const closeBtn = (
    <button
      onClick={close}
      title="Close"
      style={{
        flex: 'none',
        width: 26,
        height: 26,
        borderRadius: 'var(--radius-sm)',
        background: 'transparent',
        border: '1px solid var(--border)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        color: 'var(--ts)',
        cursor: 'pointer',
        padding: 0,
      }}
    >
      <Icon name="ph-x" size={14} color="var(--ts)" />
    </button>
  );

  return (
    <div
      onClick={(e) => {
        if (e.target === e.currentTarget) close();
      }}
      style={{
        position: 'fixed',
        inset: 0,
        background: 'var(--color-overlay)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: isMobile ? 12 : 24,
        zIndex: 60,
      }}
    >
      <div
        style={{
          // Mobile fills the padded viewport (a near-fullscreen sheet); desktop is a centered card.
          width: isMobile ? '100%' : 'min(880px, 96vw)',
          height: isMobile ? '100%' : 'min(82vh, 900px)',
          display: 'flex',
          flexDirection: 'column',
          background: 'var(--base)',
          border: '1px solid var(--border)',
          borderRadius: 'var(--radius-lg)',
          overflow: 'hidden',
          boxShadow: '0 30px 80px -20px var(--color-shadow-strong)',
        }}
      >
        {/* Header */}
        {isMobile ? (
          <div
            style={{
              flex: 'none',
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
              // Top padding clears the iOS status bar/notch — the modal card only gets a 12px
              // margin from the outer overlay (WorkerLightbox.tsx:74), which isn't enough on
              // its own, so pad further whenever the safe area is taller than the base 11px.
              padding: 'max(11px, env(safe-area-inset-top)) 13px 11px',
              borderBottom: '1px solid var(--border)',
              background: 'var(--pane)',
            }}
          >
            {/* name (bumped for prominence) + summary + meta, full width; close top-right */}
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: 9 }}>
              {detail(15)}
              {closeBtn}
            </div>
            {/* actions — wrap onto as many rows as needed rather than overflow */}
            {actions && (
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 7 }}>
                {actions}
              </div>
            )}
          </div>
        ) : (
          <div
            style={{
              flex: 'none',
              display: 'flex',
              alignItems: 'center',
              gap: 9,
              padding: '11px 14px',
              borderBottom: '1px solid var(--border)',
              background: 'var(--pane)',
            }}
          >
            {detail()}
            {actions}
            {closeBtn}
          </div>
        )}

        <div style={{ flex: 1, minHeight: 0, display: 'flex' }}>
          {body}
        </div>
      </div>
    </div>
  );
}
