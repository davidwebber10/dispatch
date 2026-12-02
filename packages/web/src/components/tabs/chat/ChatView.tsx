import { ImageViewerHost } from '../../ChatImage';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { SignedOutCard } from './SignedOutCard';
import { ConnectClaudeCard } from '../../connections/ConnectClaudeCard';
import { ApprovalCards } from './ApprovalCards';
import { OwnerPresenceInParent } from '../../share/OwnerPresence';
import { OwnerNameRows } from '../../share/OwnerNameRows';
import { SharePromptCards, useHasSharePrompts } from '../../share/SharePromptCards';
import { InterruptedCard } from './InterruptedCard';
import { ModelSwitcher } from './ModelSwitcher';
import { isClaudeAuthError } from '../../endless/ClaudeLogin';
import { MessageScroller } from '@shadcn/react/message-scroller';
import { ChatBody, type ChatBodySource } from './ChatBody';
import type { ConvItem } from '../../../api/types';
import { api, type ContentBlock } from '../../../api/client';
import { useStructuredChat } from './useStructuredChat';
import { AskQuestionCard } from './AskQuestionCard';
import { useDismissedNotices, type NoticeFilter } from '../../../stores/dismissedNotices';
import { useTerminal } from '../../../stores/tabsSelectors';
import { useConnection } from '../../../stores/connection';
import { useIsMobile } from '../../../hooks/useIsMobile';
import { ThreadDocsContext, useThreadDocChips } from '../../threadDocs';
import { DocViewer } from '../../endless/DocViewer';
import { ResumeAdviceCard } from './ResumeAdviceCard';
import { ContextIndicator } from '../../ContextIndicator';
import { modLabel } from '../../../lib/hostkeys';
import { openFileTab } from '../../../lib/openFileTab';
import { Composer } from './Composer';
import { can } from '../../../lib/profile';
import { fontVar } from '../../../lib/fontSize';

/**
 * ChatView — the structured (stream-json) thread surface, built on shadcn's
 * MessageScroller chat primitive. Structured threads have no PTY, so this IS the
 * thread (no Terminal mode). Live events + optimistic user turns come from
 * useStructuredChat; tool calls are paired with their results by id.
 */
export function ChatView({ terminalId }: { terminalId: string }) {
  const tab = useTerminal(terminalId);
  const sessionId = tab?.sessionId;
  // A thread Chat started shows Chat's messages as "VIA CHAT", not the Control Plane's name.
  const relayName = relayNameFor(tab);
  const connStatus = useConnection((s) => s.status);
  // The ACP harnesses (grok, opencode) and antigravity have no pageable REST transcript (getConversation →
  // unsupported): their full ws-ring replay IS the whole recoverable history, so the
  // older-pages machinery stays off — no phantom "Load earlier messages" on a thread with
  // nothing earlier to load. An unresolved tab keeps the pageable default (claude-code is
  // the common case).
  const { items, stale, busy, model, authRequired, send, retrySend, pending, answer, replyFromCard, denyFromCard, contextTokens, contextWindow, compacting, compactResult, apiRetry, compact, hasMore, loadingOlder, loadOlder } =
    useStructuredChat(terminalId, sessionId, { pageableHistory: tab?.type !== 'grok' && tab?.type !== 'opencode' && tab?.type !== 'antigravity' });
  const loginItem = useMemo(() => loginItemFor(tab?.type, items, !!authRequired), [tab?.type, items, authRequired]);
  // Retry after a sign-in: the last message the owner sent, again (SignedOutCard says why it is a button).
  const retryLast = useCallback(() => {
    for (let k = items.length - 1; k >= 0; k--) {
      const it = items[k];
      if (it.kind === 'user' && it.source !== 'coordinator' && it.text) { send(it.text); return; }
    }
  }, [items, send]);
  const authHidden = useMemo(() => (authRequired ? authProseToHide(items, loginItem) : new Set<ConvItem>()), [authRequired, items, loginItem]);
  // `retrySend` (W2-I): the Retry button of a bubble whose POST failed.
  const signedOutExt = useMemo(() => (authRequired && tab ? { authCard: <SignedOutCard tab={tab} auth={authRequired} onRetry={retryLast} /> } : undefined), [authRequired, tab, retryLast]);
  const authExt = useMemo(() => ({ retrySend, turnRunning: busy, ...signedOutExt }), [retrySend, busy, signedOutExt]);

  // Advice is about THIS resume, so "not now" lives in component state rather than
  // storage: a later resume of the same thread (older and larger still) should ask again.
  const [advice, setAdvice] = useState<{ ageMinutes: number; contextTokens: number } | null>(null);
  const [adviceError, setAdviceError] = useState<string | null>(null);
  // Per-thread "Resume full session" dismissals. Also NOT persisted (same reasoning as
  // `advice` above), but keyed by terminal id so it survives an in-place terminalId switch:
  // PaneTree/PaneFrame render <TabHost terminalId={tabId}/> with no `key`, so dismissing on
  // thread A, switching to B, and switching back to A reuses this SAME ChatView instance —
  // without remembering A's dismissal here, the effect below would just re-fetch and show
  // the card again.
  const [dismissedFullIds, setDismissedFullIds] = useState<Set<string>>(new Set());
  // Always-current terminalId, for the compact staleness guard in onSummarize below — that
  // callback can fire (a rejection) long after a later render has replaced the closure that
  // registered it, once the reader has already switched to a different thread.
  const terminalIdRef = useRef(terminalId); terminalIdRef.current = terminalId;

  useEffect(() => {
    // Clear any stale advice/error from a PREVIOUS terminalId before anything else — PaneTree/
    // PaneFrame render <TabHost terminalId={tabId}/> with no `key`, so switching a pane's tab
    // in place updates terminalId on this SAME ChatView instance rather than remounting it.
    // Without this, thread A's card (its age/token numbers) would keep rendering under thread
    // B's identity until B's own advice happened to resolve with shouldPrompt: true.
    setAdvice(null);
    setAdviceError(null);
    if (dismissedFullIds.has(terminalId)) return;
    let cancelled = false;
    api.getResumeAdvice(terminalId)
      .then((a) => { if (!cancelled && a.shouldPrompt) setAdvice({ ageMinutes: a.ageMinutes, contextTokens: a.contextTokens }); })
      .catch(() => { /* advisory only — never block the chat on it */ });
    return () => { cancelled = true; };
  }, [terminalId, dismissedFullIds]);

  // Status cards the reader closed with ×, scoped to this thread (stores/dismissedNotices.ts).
  const dismissedKeys = useDismissedNotices((s) => s.keys);
  const noticeFilter = useMemo<NoticeFilter>(() => ({ scope: terminalId, keys: dismissedKeys }), [terminalId, dismissedKeys]);
  const isMobile = useIsMobile();

  /**
   * "Resume full session", by button or by just sending (2026-11-06): a message sent while
   * the card shows resumes the full session anyway, so the decision is made and the card
   * goes. Remembered per thread, so switching away and back (in place — see the
   * dismissedFullIds doc comment above) doesn't bring the card back for THIS resume. Not
   * persisted: a later resume of the same thread should ask again.
   */
  function dismissResumeAdvice() {
    setAdvice(null);
    setDismissedFullIds((prev) => (prev.has(terminalId) ? prev : new Set(prev).add(terminalId)));
  }

  // What the composer calls with one finished turn (text, or text and staged images). Stable for
  // the memoized Composer: the latest `send`, advice and dismiss are read through a ref.
  const sendLive = useRef({ send, advice, dismissResumeAdvice });
  sendLive.current = { send, advice, dismissResumeAdvice };
  const handleSend = useCallback((content: string | ContentBlock[]) => {
    const live = sendLive.current;
    if (live.advice) live.dismissResumeAdvice();
    live.send(content);
  }, []);

  // Stable (W1-F): it is a key of the memoized timeline below.
  const openFileInViewer = useCallback(async (path: string) => {
    if (!sessionId) return;
    // focus:true — you're on the Threads surface, so the file comes to front. (The
    // Control Plane calls the same helper with focus:false and stays put.)
    await openFileTab(sessionId, path, { focus: true });
  }, [sessionId]);

  // A turn parked on a question is still a turn that runs (the daemon answers 409 then too), so the chip is off for it as well.
  const turnRuns = busy || compacting || !!pending || tab?.status === 'needs_input';

  // The status row under the text box. Memoized so the memoized Composer does not render on
  // each streamed delta, only when one of these values changes.
  const footer = useMemo(() => (
    <>
        {/* thin status row: muted context-window fill indicator, tappable for detail */}
        <div style={{ maxWidth: 768, margin: '6px auto 0', display: 'flex', alignItems: 'center' }}>
          {/* The active model, always shown once a thread has one, and the switcher behind it. */}
          {tab && tab.type !== 'shell' && can('model-picker') && <ModelSwitcher tab={tab} busy={turnRuns} />}
          {/* OS-aware send hint (Control Plane parity): ⌘↵ on a Mac, Ctrl+↵ elsewhere. */}
          {!isMobile && (
            <span style={{ font: `400 ${fontVar(10)} var(--font-mono)`, color: 'var(--color-text-tertiary)', marginLeft: 10 }}>{modLabel('↵')} send</span>
          )}
          <span style={{ marginLeft: 'auto' }} />
          <ContextIndicator contextTokens={contextTokens} contextWindow={contextWindow} compacting={compacting} compactResult={compactResult} model={model} terminalId={terminalId} compact={compact} showModel={false} />
        </div>
    </>
  ), [tab, turnRuns, isMobile, contextTokens, contextWindow, compacting, compactResult, model, terminalId, compact]);

  const hasPendingQuestion = !!pending?.questions?.length;
  const sharePrompts = useHasSharePrompts(terminalId);
  // Doc chips and link clicks in this thread's messages, whichever harness wrote them.
  const threadDocs = useThreadDocChips(sessionId, terminalId);

  // The body (ChatBody, one renderer with the share viewer page): this page's data, and its controls as slots.
  const paging = useMemo(() => ({ hasMore, loadingOlder, loadOlder }), [hasMore, loadingOlder, loadOlder]);
  const source = useMemo<ChatBodySource>(
    () => ({ items, busy, compacting, apiRetry, connected: connStatus === 'open', model, stale, paging }),
    [items, busy, compacting, apiRetry, connStatus, model, stale, paging],
  );
  const nameRows = useCallback((rows: React.ReactNode) => <OwnerNameRows terminalId={terminalId}>{rows}</OwnerNameRows>, [terminalId]);

  return (
    // The photo viewer lives above the rows (owner, 2026-11-20): a new line redraws an assistant turn,
    // and a viewer held by a row closed with it. Chat mode does the same (EndlessColumn).
    <ImageViewerHost>
    <ThreadDocsContext.Provider value={threadDocs}>
    <div className="chat-scope" style={{ display: 'flex', flexDirection: 'column', flex: 1, minWidth: 0, minHeight: 0, background: 'var(--color-base)' }}>
      <ChatBody
        scopeId={terminalId}
        source={source}
        ext={authExt}
        onViewFile={openFileInViewer}
        loginItem={loginItem}
        hidden={authHidden}
        relayName={relayName}
        noticeFilter={noticeFilter}
        rowsWrap={nameRows}
        question={hasPendingQuestion && pending?.questions ? (
          /* Interactive AskUserQuestion — answering unblocks the CLI (which is
             parked on stdin). Keyed by requestId so a new question mounts fresh. */
          <AskQuestionCard key={pending.requestId} questions={pending.questions} onAnswer={answer} onReply={replyFromCard} onDeny={denyFromCard} />
        ) : undefined}
        trailing={sharePrompts ? (
          /* A viewer's message on its way (share, 2026-12-01): the last row, where the message will land. */
          <MessageScroller.Item messageId="__share-prompts" style={{ display: 'flex' }}>
            <SharePromptCards terminalId={terminalId} />
          </MessageScroller.Item>
        ) : undefined}
        /* Share a thread live: the viewers' pointers and highlights over the messages, and the
           owner's own pointer out to them (desktop, live share only). The layer's container is the
           element it sits in (the scrolling element). */
        overlay={<OwnerPresenceInParent terminalId={terminalId} kind="pretty" />}
      />

      {/* Gated tools and blocked actions waiting for the person, pinned above the composer. */}
      <ApprovalCards terminalId={terminalId} pending={pending} refreshKey={`${items.length}:${connStatus}`} />
      {tab && <InterruptedCard tab={tab} />}

      {/* A hosted box signed out of Claude: the one guided "Connect your Claude account" step, above the composer. */}
      {tab?.type === 'claude-code' && !authRequired && (
        <ConnectClaudeCard />
      )}

      {/* Dismissible "resume from summary?" card, above the composer (not inside it — see
          ResumeAdviceCard's doc comment for why this exists at all). */}
      {(adviceError || advice) && (
        <div style={{ flexShrink: 0, padding: '10px 14px 0' }}>
          {adviceError && (
            <div style={{ maxWidth: 768, margin: '0 auto 8px', font: `400 ${fontVar(12)} var(--font-sans)`, color: 'var(--color-status-red)' }}>
              Couldn't summarize: {adviceError}
            </div>
          )}
          {advice && (
            <ResumeAdviceCard
              ageMinutes={advice.ageMinutes}
              contextTokens={advice.contextTokens}
              onSummarize={() => {
                // Direct call, not useStructuredChat's fire-and-forget `compact()`: a thread
                // whose structured session isn't live answers 409, and that must be visible
                // rather than looking like a summarization that quietly did nothing.
                setAdvice(null);
                setAdviceError(null);
                // Staleness guard: capture the terminal this request is FOR, and compare
                // against the always-current terminalIdRef when the response lands — the
                // daemon can answer (e.g. a 409) well after the reader has switched to a
                // different thread, and that error must not render under the new thread's
                // identity.
                const requestedTerminalId = terminalId;
                api.compactTerminal(terminalId).catch((e: any) => {
                  if (terminalIdRef.current !== requestedTerminalId) return;
                  setAdviceError(e?.message ?? String(e));
                });
              }}
              onFull={dismissResumeAdvice}
            />
          )}
        </div>
      )}

      {/* Safety net: if this thread declared a needs_you question via report_status (which only
          lands on the status/board channel, never in the transcript), surface it right above the
          composer so it isn't invisible in thread mode. */}

      {/* The composer owns the draft (W1-F): a key press renders it, not this component. */}
      <Composer terminalId={terminalId} sessionId={sessionId} tab={tab} busy={busy} turnRuns={turnRuns} onSend={handleSend} footer={footer} />
      <DocViewer owner={terminalId} />
    </div>
    </ThreadDocsContext.Provider>
    </ImageViewerHost>
  );
}


// usePageBoundaries moved to ChatBody (the body both pages draw); re-exported for the Control Plane and Chat.
export { usePageBoundaries } from './ChatBody';

/** Who relayed a coordinator-sent turn in this thread: 'Chat' for a thread Chat started, else the Dispatch name. */
export function relayNameFor(tab: { config?: Record<string, unknown> } | null | undefined): string | undefined {
  return tab?.config?.origin === 'endless' ? 'Chat' : undefined;
}

/** The thread's last result, when it is a Claude login failure in a Claude thread: it gets the login box. */
/**
 * The failed turn a sign-in fixes: the LAST result, when it is an error and the daemon said the
 * login is signed out (`authRequired`, any harness), or — for a Claude thread whose history has
 * no such event (older turns, REST pages) — its text reads like a login error.
 */
export function loginItemFor(type: string | undefined, items: ConvItem[], authRequired = false): ConvItem | null {
  if (type !== 'claude-code' && !authRequired) return null;
  for (let k = items.length - 1; k >= 0; k--) {
    const it = items[k];
    if (it.kind !== 'result') continue;
    return it.isError && (authRequired || isClaudeAuthError(it.text ?? '')) ? it : null;
  }
  return null;
}

/**
 * The CLI's own login-error prose in the failed turn (Claude Code writes "Not logged in · Please
 * run /login" as a synthetic assistant message before the error result). With the signed-out card
 * shown, it is the same raw error twice, so it is left out. Only since the last turn that worked;
 * never the prose of a turn that succeeded.
 */
export function authProseToHide(items: ConvItem[], loginItem: ConvItem | null): Set<ConvItem> {
  const out = new Set<ConvItem>();
  if (!loginItem) return out;
  // From the end, not from the result: a REST page and the ws replay can order the turn's
  // synthetic prose after its result.
  for (let k = items.length - 1; k >= 0; k--) {
    const it = items[k];
    // The run of failures since the last turn that WORKED (a REST page and the ws replay can put
    // a second copy of the user's message between the prose and the result).
    if (it.kind === 'result' && !it.isError) break;
    if (it.kind === 'assistant' && isClaudeAuthError(it.text ?? '') && (it.text ?? '').length < 300) out.add(it);
  }
  return out;
}

// The timeline walk and its leaf components live in ./timeline (W1-F). Re-exported here because
// the Control Plane timeline, Chat and the tests import them from this file.
export { renderTimeline, type TimelineExtensions, TaskNotice, MachineryBlock, ToolGroup, type ToolPair, UserBubble, AssistantText, Thinking, ResultFooter, StickToEndOnLoad, BootstrapOlderPages, LoadEarlierButton, LoadingOlderPill, JumpButton } from './timeline';
