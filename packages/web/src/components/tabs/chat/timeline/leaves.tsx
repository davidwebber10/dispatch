import { memo, useContext, useEffect, useState, type ReactNode } from 'react';
import { TOGGLE_ATTR } from '../../../../share/presence/parts';
import { Sparkle, Brain, CaretRight, CheckCircle, WarningCircle, ArrowBendDownRight, ArrowClockwise, Microphone } from '@phosphor-icons/react';
import { voiceLineText } from '../../../voice/voiceText';
import type { ConvItem } from '../../../../api/types';
import { friendlyModelName } from '../../../../lib/modelName';
import { ClaudeLogin } from '../../../endless/ClaudeLogin';
import { useDispatchName } from '../../../../stores/settings';
import { InsightText } from '../../../InsightText';
import type { LedgerChips } from '../../../../lib/ledgerRefs';
import { useThreadDocs } from '../../../threadDocsContext';
import { Spinner } from '../../../common/Spinner';
import { ToolCall, editDiffStat } from '../../ToolCall';
import { useToolExpanded, useToolGroupExpanded, useThoughtExpanded, uiKeyOf } from '../../../../hooks/useToolUIState';
import { useRecentlyChanged } from '../../../../hooks/useThrottledValue';
import { hostCopy } from '../../../../lib/hostCopy';
import { rowKey } from './stableId';
import { fontVar } from '../../../../lib/fontSize';
import { askLook } from '../askLook';
import { toolLook } from './toolLook';
import { LookGroupHeader, LookStrip, groupFrameStyle } from './toolLookViews';
import { useToolCallsView } from '../../../../lib/toolCallsMode';
import { ShareNameRows, ViewerBubble, ViewerSender, humanMessageBox } from '../../../../share/ViewerBubble';
import { useViewerColorByName } from '../../../share/useViewerColor';

// The leaf rows are memoized (W1-F): renderTimeline builds new elements on every walk, and a walk
// happens for each streamed delta. A row whose props are equal (the same text, the same item) is
// then skipped, so a delta renders the block that grew and not the whole transcript.

/**
 * A system-injected background-task completion (see lib/taskNotification.ts). Styled to
 * read as machine bookkeeping, not speech: muted, small, flush-left, at the same indent as
 * a tool row — which is what it is, structurally, the tail of a backgrounded tool call.
 * Only the CLI's own <summary> line is shown; the surrounding XML (task-id, tool-use-id,
 * output-file) is bookkeeping the reader has no use for.
 */
export const TaskNotice = memo(function TaskNotice({ text }: { text: string }) {
  // A look direction (toolLook.ts) marks a warning notice ("did not connect") as a warning, still quiet.
  if (toolLook() !== 'current' && /did not connect|not reachable/i.test(text)) {
    return (
      <div data-testid="task-notice-warn" style={{ display: 'flex', alignItems: 'flex-start', gap: 7, padding: '4px 6px', minWidth: 0 }}>
        <WarningCircle size={13} weight="bold" color="var(--color-status-amber)" style={{ flexShrink: 0, marginTop: 1 }} />
        <span style={{ minWidth: 0, fontSize: fontVar(11.5), lineHeight: 1.45, color: 'var(--color-text-tertiary)', display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }} title={text}>{text}</span>
      </div>
    );
  }
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 7, padding: '4px 6px', minWidth: 0 }}>
      <CheckCircle size={13} weight="bold" color="var(--color-text-tertiary)" style={{ flexShrink: 0 }} />
      <span style={{ minWidth: 0, fontSize: fontVar(11.5), color: 'var(--color-text-tertiary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={text}>
        {text}
      </span>
    </div>
  );
});

/** One assistant turn: a flush-left flex-column holding all its blocks. */
export function AssistantTurn({ children }: { children: React.ReactNode }) {
  return (
    <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 12 }}>
      {children}
    </div>
  );
}

/**
 * A consecutive run of machinery (tool calls/groups/orphan results) fenced by hairlines —
 * the redesign renders a turn's tool activity as one strip of terminal-ish rows between
 * prose paragraphs. Inner rows separate with a fainter hairline; the strip has no side
 * borders or background, so it stays quieter than a card.
 */
export function MachineryBlock({ nodes, bare = false }: { nodes: React.ReactNode[]; bare?: boolean }) {
  const look = toolLook();
  if (look !== 'current') return <LookStrip look={look} nodes={nodes} bare={bare} />;
  return (
    // Full-bleed (David's call): the -20px margins cancel MessageScroller.Content's side
    // padding so row hover backgrounds run edge to edge; each row re-adds the 20px as its
    // OWN padding, which keeps the caret exactly on the text rail.
    // `bare`: drawn inside an ActivityFold (activityFold.tsx), which draws the frame itself.
    <div style={bare ? { display: 'flex', flexDirection: 'column' } : { display: 'flex', flexDirection: 'column', margin: '0 -20px', borderTop: '1px solid var(--color-hover)', borderBottom: '1px solid var(--color-hover)' }}>
      {nodes.map((n, i) => (
        <div key={i} style={{ minWidth: 0, borderTop: i > 0 ? '1px solid color-mix(in srgb, var(--color-hover) 55%, transparent)' : 'none' }}>{n}</div>
      ))}
    </div>
  );
}

/** One run member paired with its already-resolved result (by toolId, or en bloc by
 * position — see renderTimeline's `pairs` construction), so ToolGroup never has to
 * re-derive pairing. */
export type ToolPair = { tool: ConvItem; result?: ConvItem };

/**
 * A run of consecutive same-tool calls, collapsed to one row. Six Reads in a turn
 * would otherwise be six separate rows that bury the assistant's prose.
 *
 * Expansion is TRI-STATE via `useToolGroupExpanded` — `undefined` (untouched) means
 * "auto": expanded while any member is running, collapsed once the whole run settles.
 * The instant the reader manually toggles it (`true`/`false`), that choice wins
 * permanently thereafter, including across the running→settled transition — a manual
 * COLLAPSE while a member is still running must stick, not get forced back open by
 * `running`, and a manual EXPAND must survive the run settling. A plain boolean (as
 * `open || running` used to compute it) can't represent "the reader hasn't touched
 * this yet" as distinct from "the reader chose collapsed."
 *
 * A LONE call is drawn by this component too (2026-11-27, owner: an open call "resets the
 * scroll" and then closes). A lone call used to be a bare <ToolCall>; when a second call of
 * the same tool arrived, the row became a <ToolGroup>, a different component in the same
 * place, so React built the open call again (its output box went back to the top). When the
 * run settled, the untouched group collapsed and the open call was gone. Now one call is a
 * group of one with no header, and the calls sit in the same place of the same DOM shape for
 * any count, so the open call's DOM node (and the reader's scroll position in it) stays.
 * A call the reader opened also counts as touching the group: the group then stays open
 * when the run settles.
 *
 * Expansion state is keyed off the FIRST member's id, which is immutable as a run
 * grows — renderTimeline keys the group by that same first item. Uses `toolId ?? uuid` (not the
 * reverse): `useStructuredChat` upgrades every content block of an assistant message to
 * that message's single `uuid` once the whole-message event lands, so several distinct
 * groups within one settled parallel-tool turn would otherwise collide on the same
 * `group:<uuid>` key and share one expansion toggle. `toolId` is unique per tool_use.
 */
export function ToolGroup({ pairs, onViewFile }: { pairs: ToolPair[]; onViewFile?: (p: string) => void }) {
  const firstId = uiKeyOf(pairs[0].tool);
  const running = pairs.some((p) => !p.result);
  // Shown (lib/toolCallsMode.ts): an untouched group is open, settled or not.
  const mode = useToolCallsView();
  const [manualOpen, setManualOpen] = useToolGroupExpanded(firstId ? `group:${firstId}` : undefined, undefined, mode.epoch);
  const single = pairs.length === 1;
  // The reader opened a call of this run and never touched the group header: keep the run
  // open for good (stored as a manual expand below), or the open call closes when the run settles.
  const memberOpen = !single && !mode.shown && manualOpen === undefined && pairs.some((p) => useToolExpanded.peek(uiKeyOf(p.tool), mode.epoch) === true);
  useEffect(() => { if (memberOpen) setManualOpen(true); });
  const expanded = single || (manualOpen === undefined ? mode.shown || running || memberOpen : manualOpen);
  const toolName = pairs[0].tool.toolName ?? 'tool';
  const lines = pairs.reduce((n, p) => n + (p.result?.text?.split('\n').length ?? 0), 0);
  // Aggregate edit stat across the run (the redesign's `+33 −9`): only shown when EVERY
  // member yields a stat — a mixed/partial sum would misstate the run.
  const stats = pairs.map((p) => editDiffStat(p.tool.toolName, p.tool.toolInput));
  const diff = stats.length > 0 && stats.every((s): s is { add: number; del: number } => s !== null)
    ? stats.reduce((a, s) => ({ add: a.add + s.add, del: a.del + s.del }), { add: 0, del: 0 })
    : null;

  const look = toolLook();
  if (look !== 'current') {
    // A look direction (toolLook.ts): the same tree shape as below (header slot, then the calls).
    const frame = groupFrameStyle(look);
    return (
      <div style={{ display: 'flex', flexDirection: 'column', ...(single ? {} : frame) }}>
        {!single && <LookGroupHeader look={look} pairs={pairs} open={expanded} running={running} onClick={() => setManualOpen(!expanded)} />}
        <div style={{ display: 'flex', flexDirection: 'column', paddingBottom: expanded && !single ? 4 : 0, gap: look === 'cards' && single ? 0 : 0 }}>
          {expanded && pairs.map(({ tool: t, result }) => (
            <ToolCall key={rowKey(t)} tool={t} result={result} onViewFile={onViewFile} />
          ))}
        </div>
      </div>
    );
  }
  if (expanded) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column' }}>
        {/* No header for one call. The slot stays (false, then the header), so the calls below
            keep their place in the tree when a second call makes this a real group. */}
        {!single && <GroupHeader toolName={toolName} count={pairs.length} lines={lines} diff={diff} running={running} open onClick={() => setManualOpen(false)} />}
        {/* Members flush-left with the header (no indent — David's call): the caret column
            on each row already provides the visual hierarchy. */}
        <div style={{ display: 'flex', flexDirection: 'column', paddingBottom: single ? 0 : 4 }}>
          {pairs.map(({ tool: t, result }) => (
            <ToolCall key={rowKey(t)} tool={t} result={result} onViewFile={onViewFile} />
          ))}
        </div>
      </div>
    );
  }
  return <GroupHeader toolName={toolName} count={pairs.length} lines={lines} diff={diff} running={running} open={false} onClick={() => setManualOpen(true)} />;
}

function GroupHeader({ toolName, count, lines, diff, running, open, onClick }: { toolName: string; count: number; lines: number; diff: { add: number; del: number } | null; running: boolean; open: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      aria-expanded={open}
      onClick={onClick}
      {...{ [TOGGLE_ATTR]: '' }}
      style={{ width: '100%', textAlign: 'left', background: 'none', border: 'none', cursor: 'pointer', padding: '0 20px', height: 30, display: 'flex', gap: 10, alignItems: 'center' }}
      onMouseEnter={(e) => { e.currentTarget.style.background = 'var(--color-hover)'; }}
      onMouseLeave={(e) => { e.currentTarget.style.background = 'none'; }}
    >
      <span style={{ width: 14, flexShrink: 0, display: 'flex', justifyContent: 'flex-start' }}>
        <CaretRight size={10} weight="bold" style={{ color: 'var(--color-text-tertiary)', transition: 'transform .12s ease', transform: open ? 'rotate(90deg)' : 'none' }} />
      </span>
      <span style={{ flexShrink: 0, font: `400 ${fontVar(11.5)} var(--font-mono)`, color: 'var(--color-text-secondary)' }}>{toolName}</span>
      <span style={{ flexShrink: 0, font: `400 ${fontVar(11.5)} var(--font-mono)`, color: 'var(--color-text-tertiary)' }}>×{count}</span>
      <span style={{ flex: 1, minWidth: 0 }} />
      {diff && <span style={{ flexShrink: 0, font: `400 ${fontVar(11)} var(--font-mono)`, color: 'color-mix(in srgb, var(--color-status-green) 60%, var(--color-text-primary))' }}>+{diff.add} −{diff.del}</span>}
      {running
        ? <span className="chat-shimmer" style={{ flexShrink: 0, fontSize: fontVar(11) }}>running…</span>
        : !diff && <span style={{ flexShrink: 0, font: `400 ${fontVar(11)} var(--font-mono)`, color: 'var(--color-text-tertiary)' }}>{lines} line{lines !== 1 ? 's' : ''}</span>}
    </button>
  );
}

// Centered in the visible chat area (55vh ≈ the space above the composer on a phone),
// replacing the EmptyState while the socket is down — see the render-site comment.
export function ReconnectingState() {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 12, height: '55vh', color: 'var(--color-text-secondary)', fontSize: fontVar(13.5) }}>
      <Spinner size={22} />
      <span>{hostCopy('thread.reconnecting', 'Reconnecting…')}</span>
    </div>
  );
}

/** `text`: the line under the icon (the share viewer cannot send, so it says "No messages yet."). */
export function EmptyState({ model, text = 'Send a message to start the conversation.' }: { model?: string; text?: string }) {
  return (
    <div style={{ color: 'var(--color-text-tertiary)', fontSize: fontVar(13.5), textAlign: 'center', padding: '48px 0' }}>
      <Sparkle size={28} weight="duotone" color="var(--color-accent)" style={{ marginBottom: 10 }} />
      <div style={{ color: 'var(--color-text-secondary)' }}>{text}</div>
      {model && <div style={{ marginTop: 6, fontSize: fontVar(11.5), fontFamily: 'var(--font-mono)', color: 'var(--color-text-tertiary)' }}>{friendlyModelName(model) ?? model}</div>}
    </div>
  );
}

// A 'user'-role turn the coordinator sent on the human's behalf (spawn_agent / message_agent)
// still needs its own right-aligned slot in the timeline (it's structurally a user turn), but
// reading it as "sent by the human" would be misleading — so it gets a small "via {Dispatch
// name}" label (same ArrowBendDownRight "relayed" icon the coordinator's own Stream uses for
// injected notices) and a muted/bordered bubble instead of the bright human-accent one.
// `source === 'user'` or undefined (untagged/legacy) renders exactly like before.
// `relayName` overrides the Dispatch name: a thread Chat started reads "via Chat".
// `sendState` (W2-I): the bubble was added at Send, before the daemon's echo. 'sending' dims it;
// 'failed' adds a "Not sent" line and, when the surface can send again, a Retry button.
// A shared viewer's prompt (`source === 'viewer'`, 2026-12-01) is another person's message: the
// ViewerBubble (accent tint and border, the sender's name and initials dot in their pointer color),
// also inside a run, since a run may mix the owner and viewers.
// `voice` (4.18): the owner said it by voice. A small Voice mark under the bubble says so.
export const UserBubble = memo(function UserBubble({ text, source, grouped = false, relayName, viewerName, renderText, sendState, onRetry, voice = false }: { text: string; source?: 'user' | 'coordinator' | 'viewer'; grouped?: boolean; relayName?: string; viewerName?: string; renderText?: (text: string) => ReactNode; sendState?: 'sending' | 'failed'; onRetry?: () => void; voice?: boolean }) {
  const dispatchName = useDispatchName();
  const fromViewer = source === 'viewer';
  // Not the owner's own words: the muted bubble and a label above it.
  const viaCoordinator = source === 'coordinator';
  const ask = askLook();
  const viewerColor = useViewerColorByName(fromViewer ? viewerName : undefined);
  // A shared thread: a name row on every message ("You" on my own), one box for every sender (ViewerBubble.tsx).
  const nameRows = useContext(ShareNameRows);
  const named = !!nameRows && !viaCoordinator;
  if (fromViewer) {
    return (
      <div data-human-message="" style={humanMessageBox(grouped)}>
        <ViewerBubble name={viewerName ?? 'A viewer'} color={viewerColor} compact={ask}>{renderText ? renderText(text) : text}</ViewerBubble>
      </div>
    );
  }
  return (
    <div data-human-message="" style={named ? humanMessageBox(grouped) : { alignSelf: 'flex-end', maxWidth: '82%', display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 8, padding: grouped ? '0 0 4px' : '8px 0 4px' }}>
      {named && <ViewerSender name="You" color={nameRows.youColor} />}
      {/* Turn meta: the relay attribution above a coordinator-sent turn. The owner's own bubble
          has no label (owner 2026-11-29: no "YOU" above their own messages); its accent colour
          and right alignment already say whose it is. A `grouped` bubble (back-to-back sends with
          no agent response between) omits the label: one covers the whole run. No timestamp yet:
          ConvItems carry no wall-clock time, and a fabricated one would lie on every replayed item. */}
      {grouped || !viaCoordinator ? null : (
        <div style={{ display: 'flex', alignItems: 'center', gap: 5, font: `500 ${fontVar(9.5)} var(--font-mono)`, letterSpacing: '1.3px', color: 'var(--color-accent)' }}>
          <ArrowBendDownRight size={11} weight="bold" />
          {`VIA ${(relayName ?? dispatchName).toUpperCase()}`}
        </div>
      )}
      <div
        data-testid="user-bubble"
        // An accent-filled bubble needs its own selection colour (theme.css): the global one is accent-tinted.
        className={viaCoordinator ? undefined : 'on-accent-select'}
        data-send-state={sendState}
        aria-busy={sendState === 'sending' || undefined}
        style={ask ? {
          ...(sendState ? { opacity: sendState === 'sending' ? 0.72 : 0.6 } : {}),
          // The OS look (askLook.tsx): the Pretty bubble in OS type and radius (text-sm, rounded-lg, px-4 py-2.5).
          background: viaCoordinator ? 'var(--color-elevated)' : 'var(--color-accent)',
          border: viaCoordinator ? '1px solid var(--color-border)' : 'none',
          color: viaCoordinator ? 'var(--color-text-primary)' : 'var(--color-on-accent)',
          borderRadius: 'var(--radius-lg)',
          padding: '10px 16px',
          font: `400 ${fontVar(14)}/${fontVar(20)} var(--font-sans)`,
          whiteSpace: 'pre-wrap',
          wordBreak: 'break-word',
        } : {
          ...(sendState ? { opacity: sendState === 'sending' ? 0.72 : 0.6 } : {}),
          background: viaCoordinator ? 'var(--color-elevated)' : 'var(--color-accent)',
          border: viaCoordinator ? '1px solid var(--color-border)' : 'none',
          color: viaCoordinator ? 'var(--color-text-primary)' : 'var(--color-on-accent)',
          borderRadius: 'var(--radius-md)',
          padding: '12px 15px',
          font: `500 ${fontVar(15.5)} var(--font-sans)`,
          lineHeight: 1.55,
          whiteSpace: 'pre-wrap',
          wordBreak: 'break-word',
        }}
      >
        {renderText ? renderText(text) : text}
      </div>
      {voice && (
        <span data-testid="thread-voice-mark" title="Sent by voice" style={{ display: 'inline-flex', alignItems: 'center', gap: 4, font: `500 ${fontVar(11)} var(--font-sans)`, color: 'var(--color-text-tertiary)' }}>
          <Microphone size={12} weight="bold" />Voice
        </span>
      )}
      {sendState === 'failed' && (
        <div role="status" style={{ display: 'flex', alignItems: 'center', gap: 8, font: `500 ${fontVar(12)} var(--font-sans)`, color: 'var(--color-status-red)' }}>
          <WarningCircle size={14} weight="fill" />
          <span>Not sent</span>
          {onRetry && (
            <button
              type="button"
              onClick={onRetry}
              style={{ display: 'inline-flex', alignItems: 'center', gap: 5, minHeight: 28, padding: '0 10px', background: 'var(--color-elevated)', border: '1px solid var(--color-border-strong)', borderRadius: 'var(--radius-md)', color: 'var(--color-text-primary)', font: `500 ${fontVar(12)} var(--font-sans)`, cursor: 'pointer' }}
            >
              <ArrowClockwise size={13} weight="bold" />
              Retry
            </button>
          )}
        </div>
      )}
    </div>
  );
});

/** One line of a voice talk with the thread (4.18): small and muted, not a bubble. */
export const VoiceLine = memo(function VoiceLine({ who, text, failed }: { who: 'owner' | 'voice' | 'tool'; text: string; failed?: boolean }) {
  return (
    <div data-testid="voice-line" style={{ display: 'flex', alignItems: 'flex-start', gap: 7, padding: '2px 6px', minWidth: 0, fontSize: fontVar(12), lineHeight: 1.45, color: failed ? 'var(--color-status-red)' : 'var(--color-text-tertiary)' }}>
      <Microphone size={13} weight="bold" style={{ flexShrink: 0, marginTop: 2 }} aria-hidden />
      <span style={{ minWidth: 0, wordBreak: 'break-word' }}>{voiceLineText(who, text)}</span>
    </div>
  );
});

// Assistant prose flows through the SHARED <InsightText>; the chat surface uses the redesign's
// left-railed clamped insight blocks (variant="rail") rather than the coordinator's tinted
// callouts. The wrapper sets the redesign's reading size — md-view inherits it.
// `ledger` (the Control Plane) draws known ledger numbers as chips.
//
// A text that changes is a message that still streams (W2-E). The leaf sees that by itself
// (useRecentlyChanged), so each surface that draws it (a thread, the Control Plane) gets the
// throttled parser, and the flag always ends: STREAM_QUIET_MS after the last delta the message is
// rendered once more in one pass, as a message from history is.
const STREAM_QUIET_MS = 400;
export const AssistantText = memo(function AssistantText({ text, ledger }: { text: string; ledger?: LedgerChips }) {
  const docs = useThreadDocs();
  const streaming = useRecentlyChanged(text, STREAM_QUIET_MS);
  if (!text) return null;
  return (
    // The OS look (askLook.tsx): OS reading type, text-sm leading-relaxed.
    <div style={askLook() ? { fontSize: fontVar(14), lineHeight: 1.625, minWidth: 0 } : { fontSize: fontVar(14.5), lineHeight: 1.75, minWidth: 0 }}>
      <InsightText source={text} scheme="global" variant="rail" docs={docs} ledger={ledger} streaming={streaming} />
    </div>
  );
});

// Collapsed, the row IS the preview: brain icon + the thought's first words in one dim italic
// line (the icon alone says "thinking" — pairing the word with a preview read as two competing
// texts). A Grok turn interleaves many thinking blocks between tool calls, so a column of
// identical "Thinking" rows is unscannable, but so is a column of full-width ragged prose —
// hence the single ellipsized line, width-capped so it doesn't stretch edge to edge. The word
// "Thinking" returns as the header only while the row is open.
/** `id`: the block's stable key (hooks/useToolUIState `uiKeyOf`). The open state lives under it, so
 *  it survives the remount that every appended block and the uuid upgrade cause (2026-11-06). */
export const Thinking = memo(function Thinking({ id, text }: { id?: string; text: string }) {
  const [open, setOpen] = useThoughtExpanded(id, false);
  if (!text.trim()) return null;
  // One flat line: collapse whitespace, drop backtick fences — markdown isn't rendered here,
  // so literal backticks are just clutter in a preview.
  const preview = text.trim().replace(/\s+/g, ' ').replace(/`/g, '');
  return (
    <div>
      <button
        onClick={() => setOpen((o) => !o)}
        style={{ display: 'flex', alignItems: 'center', gap: 6, maxWidth: '100%', minWidth: 0, textAlign: 'left', background: 'none', border: 'none', cursor: 'pointer', color: 'var(--color-text-tertiary)', font: `italic 400 ${fontVar(12.5)} var(--font-sans)`, padding: 0 }}
      >
        <CaretRight size={11} weight="bold" style={{ flexShrink: 0, transition: 'transform .12s', transform: open ? 'rotate(90deg)' : 'none' }} />
        <Brain size={13} weight="duotone" style={{ flexShrink: 0 }} />
        {open ? (
          <span style={{ flexShrink: 0, color: 'var(--color-text-secondary)' }}>Thinking</span>
        ) : (
          <span style={{ minWidth: 0, maxWidth: 520, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {preview || 'Thinking'}
          </span>
        )}
      </button>
      {open && (
        <div style={{ marginTop: 5, paddingLeft: 12, color: 'var(--color-text-secondary)', font: `italic 400 ${fontVar(13)} var(--font-sans)`, lineHeight: 1.55, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
          {text}
        </div>
      )}
    </div>
  );
});

/** Under a turn that failed on the Claude login: log the daemon in, then the user sends again. */
function ResultLogin() {
  const [done, setDone] = useState(false);
  if (done) return <div style={{ fontSize: fontVar(12.5), color: 'var(--color-text-secondary)' }}>Logged in. Send your message again.</div>;
  return <ClaudeLogin onDone={() => setDone(true)} />;
}

export const ResultFooter = memo(function ResultFooter({ item, login = false }: { item: ConvItem; login?: boolean }) {
  const parts: string[] = [];
  if (typeof item.costUsd === 'number') parts.push(`$${item.costUsd.toFixed(item.costUsd < 0.01 ? 4 : 2)}`);
  const tok = (item.tokensIn ?? 0) + (item.tokensOut ?? 0);
  if (tok > 0) parts.push(`${tok.toLocaleString()} tok`);
  if (item.durationMs) parts.push(`${(item.durationMs / 1000).toFixed(1)}s`);
  if (item.turns) parts.push(`${item.turns} turn${item.turns !== 1 ? 's' : ''}`);
  if (item.isError) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, color: 'var(--color-status-red)', font: `400 ${fontVar(12)} var(--font-sans)` }}>
          <WarningCircle size={14} weight="fill" /> {item.text || 'Turn ended with an error'}
          {parts.length > 0 && <span style={{ opacity: 0.7 }}> · {parts.join(' · ')}</span>}
        </div>
        {login && <ResultLogin />}
      </div>
    );
  }
  if (parts.length === 0) return null;
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 6, color: 'var(--color-text-secondary)', font: `400 ${fontVar(11.5)} var(--font-mono)` }}>
      <CheckCircle size={13} weight="fill" color="var(--color-accent)" /> {parts.join(' · ')}
    </div>
  );
});
