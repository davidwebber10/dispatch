import type { ReactNode } from 'react';
import { MessageScroller } from '@shadcn/react/message-scroller';
import type { ConvItem, PermissionQuestion } from '../../../../api/types';
import { AnsweredQuestionCard } from '../AskQuestionCard';
import { DismissableStatusNotice } from '../StatusNotice';
import { noticeHidden, type NoticeFilter } from '../../../../stores/dismissedNotices';
import { isReportStatusTool, parseReportStatus, reportStatusKey } from '../reportStatus';
import { ModelNotice } from '../ModelNotice';
import { ChatImage } from '../../../ChatImage';
import { ToolResult } from '../../ToolCall';
import { uiKeyOf } from '../../../../hooks/useToolUIState';
import { rowKey } from './stableId';
import { AssistantTurn, MachineryBlock, ToolGroup, UserBubble, AssistantText, Thinking, ResultFooter, TaskNotice, VoiceLine, type ToolPair } from './leaves';
import { stripSpokenLine, stripVoiceSuffix } from '../../../voice/voiceText';
import { ActivityFold, foldsActivity } from './activityFold';
import { inboxCardOn, isInboxSend } from './toolLook';
import { InboxSentCard } from './InboxSentCard';
import { shareItemAttr } from './shareAnchor';

/**
 * Surface-specific hooks into renderTimeline, so one renderer serves every transcript view.
 * Every hook is optional; leaving one out keeps the thread view's own rendering. Used by the
 * Control Plane (overseer/timeline.tsx's controlPlaneTimeline) for its agent cards, its
 * agency notices and its ledger chips, and by Chat (endless/timeline.tsx's chatTimeline)
 * for its cards, its doc chips and its per-message anchors.
 */
export interface TimelineExtensions {
  /** A tool call drawn as a custom card, given its paired result (if any yet). Return
   *  undefined to fall through to the default rendering, or null to draw nothing — the
   *  call's paired result is then hidden too. The card sits in the assistant turn's column,
   *  outside any machinery strip, and is never folded into a same-tool ToolGroup. */
  toolCard?(tool: ConvItem, result: ConvItem | undefined): ReactNode | undefined;
  /** True to drop a standalone tool result (one whose call is not in the window). */
  hideResult?(result: ConvItem): boolean;
  /** A user turn drawn as something other than the human's bubble (e.g. a daemon notice that
   *  arrived on the user role). Return undefined for the default UserBubble, null to drop the
   *  turn. A custom row is its own centered row: it is not part of the human's turn, so it
   *  draws no turn separator and does not group with the bubbles around it. */
  userRow?(item: ConvItem): ReactNode | undefined;
  /** Assistant prose, given the item it came from. Default: <AssistantText>. */
  prose?(text: string, item: ConvItem): ReactNode;
  /** Drawn in place of the login-error result (`loginItem`): Pretty's signed-out card. */
  authCard?: ReactNode;
  /** Plain (non-markdown) text inside user bubbles and report_status cards. Default: the text. */
  plainText?(text: string): ReactNode;
  /** Wraps each drawn unit, given the items it draws in order: one item, a tool call with its
   *  paired result, or a same-tool run with its results. For a surface that needs its own
   *  anchor, highlight or label around every message (Chat: per-message scroll ids, the search
   *  focus outline, the project label and file chips). It never changes the grouping, keys or
   *  pairing. Default: the node as is. */
  frame?(items: ConvItem[], node: ReactNode): ReactNode;
  /** Send again the message of a failed local bubble (W2-I). Absent: the bubble shows "Not sent" with no button. */
  retrySend?(localId: string): void;
  /** True to hold a folded activity strip open, given the calls and results it folds. Chat: the strip
   *  holds the search focus, so its message anchors must be in the page for the scroll to reach. */
  foldOpen?(items: ConvItem[]): boolean;
  /** The surface's turn still runs. The strip at the very end of the timeline then stays live (the
   *  spinner and the clock) in the pause between two calls, when none of its calls is open. */
  turnRunning?: boolean;
}

/**
 * Walk the timeline, pairing each tool with its result by id (parallel-safe) and
 * grouping each assistant turn into ONE row: a flush-left column holding that
 * turn's text / thinking / tool cards / footer. A `user` turn breaks the group
 * and renders its own right-aligned bubble. `pageBoundaries` (see usePageBoundaries)
 * also forces a break — otherwise a loadOlder() prepend
 * could silently merge into a group that already existed, defeating scroll preservation.
 * `onViewFile` undefined: a tool call offers no "View file" (the read-only share viewer page).
 */
export function renderTimeline(items: ConvItem[], onViewFile: ((p: string) => void) | undefined, pageBoundaries: Set<ConvItem>, relayName?: string, loginItem?: ConvItem | null, notices?: NoticeFilter, ext?: TimelineExtensions) {
  // Map tool_use id -> its result item, so paired results aren't rendered standalone.
  const resultById = new Map<string, ConvItem>();
  // Set of tool ids that actually have a tool card, so an ORPHAN result (whose tool
  // was trimmed from the replay ring / arrived out of order) is still rendered
  // standalone instead of being silently dropped.
  const toolIds = new Set<string>();
  // Results already folded into a tool row by ADJACENCY pairing (the id-less shape). Filled
  // during the walk below — a result is always reached after the tool that claimed it.
  const consumed = new Set<ConvItem>();
  for (const it of items) {
    if (it.kind === 'tool-result' && it.toolId) resultById.set(it.toolId, it);
    if (it.kind === 'tool' && it.toolId) toolIds.add(it.toolId);
  }

  // A surface's frame around each drawn unit (ext.frame); identity when it has none.
  const frame = (covered: ConvItem[], node: React.ReactNode): React.ReactNode => (ext?.frame ? ext.frame(covered, node) : node);

  const rows: React.ReactNode[] = [];
  // Whether the previously RENDERED row was part of the human's turn (bubble or attached
  // image). Consecutive user rows group: no separators between.
  // Strict adjacency (David's final rule): grouped when NOTHING rendered between them,
  // split when ANYTHING did — including a tool strip.
  let lastRowWasUser = false;
  let group: { key: string; nodes: React.ReactNode[] } | null = null;
  // Consecutive machinery nodes (tool calls/groups/orphan results) coalesce into ONE
  // hairline-bordered block per the redesign — a run of calls reads as a single strip of
  // terminal output between prose paragraphs, not a stack of standalone cards.
  let mach: { key: string; nodes: React.ReactNode[]; pairs: ToolPair[] } | null = null;
  // A strip of tool calls folds under one row (ActivityFold, owner 2026-11-27), except where the
  // fold is switched off (foldsActivity: the OS look, for now). A strip of only orphan results has
  // no calls to sum up and stays the plain strip.
  const fold = foldsActivity();
  // The Inbox card direction (toolLook.ts): a call that posts an Inbox card draws the card it sent.
  const inboxCards = inboxCardOn();
  // `tail`: the strip is the last thing in the timeline (only the final flush passes it).
  // `turnFailed`: the item that closes the strip is a turn that ended in error (a `result` with
  // isError): the one case its fold row is red (owner 2026-11-30).
  const flushMach = (tail = false, turnFailed = false) => {
    if (mach && mach.nodes.length > 0 && group) {
      const pairs = mach.pairs;
      const pairItems = pairs.flatMap((p) => (p.result ? [p.tool, p.result] : [p.tool]));
      // The fold is a share anchor of every item in it (shareAnchor.ts): a viewer's pointer on a tool
      // call stays in sight while the owner's strip is closed. An open row inside is the closer anchor.
      group.nodes.push(fold && pairs.length > 0
        ? <div key={`m-${mach.key}`} {...shareItemAttr(pairItems)} style={{ display: 'flex', flexDirection: 'column' }}><ActivityFold foldKey={mach.key} nodes={mach.nodes} pairs={pairs} onViewFile={onViewFile} live={tail && !!ext?.turnRunning} turnFailed={turnFailed} forceOpen={!!ext?.foldOpen?.(pairItems)} /></div>
        : <MachineryBlock key={`m-${mach.key}`} nodes={mach.nodes} />);
    }
    mach = null;
  };
  const flushGroup = (tail = false) => {
    flushMach(tail);
    if (group && group.nodes.length > 0) {
      rows.push(
        <MessageScroller.Item key={group.key} messageId={group.key} style={{ display: 'flex' }}>
          <AssistantTurn>{group.nodes}</AssistantTurn>
        </MessageScroller.Item>,
      );
      lastRowWasUser = false;
    }
    group = null;
  };
  // The group and the strip take the key of their FIRST item and keep it (see the note at the
  // end of the walk): a later call in the same strip must not build the strip again.
  // `covered`: the items the node draws, for its share anchor (shareAnchor.ts).
  const pushMach = (id: string, node: React.ReactNode, covered: ConvItem[], pairs: ToolPair[] = []) => {
    if (!group) group = { key: id, nodes: [] };
    if (!mach) mach = { key: id, nodes: [], pairs: [] };
    mach.nodes.push(<div key={id} {...shareItemAttr(covered)}>{node}</div>);
    mach.pairs.push(...pairs);
  };

  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const id = rowKey(it);

    // A page boundary closes the group even when its item draws nothing (a blank block, below):
    // the group keys rely on a group never growing at its start.
    if (pageBoundaries.has(it)) flushGroup();

    // A blank assistant/thinking item (a streamed message whose text block is empty —
    // the common shape when a message only carries tool calls) renders nothing, but if
    // it reaches the push path it still SPLITS a machinery strip in two and occupies a
    // flex-gap slot — the "inconsistent tool-call spacing" bug: hollow hairline bands
    // between blocks that should have been one strip. Skip it before it breaks anything.
    if ((it.kind === 'assistant' || it.kind === 'thinking') && !(it.text ?? '').trim()) continue;

    if (it.kind === 'user') {
      const custom = ext?.userRow?.(it);
      if (custom === null) continue;
      if (custom !== undefined) {
        flushGroup();
        rows.push(
          <MessageScroller.Item key={id} messageId={id} {...shareItemAttr([it])} style={{ display: 'flex', flexDirection: 'column' }}>
            {frame([it], custom)}
          </MessageScroller.Item>,
        );
        lastRowWasUser = false;
        continue;
      }
      flushGroup();
      // Turn separator: a hairline between the previous assistant block and this user turn,
      // so long threads read as clearly delimited exchanges (redesign). Not before the
      // first row, and not between CONSECUTIVE user rows — back-to-back sends read as one
      // turn: the rest grouped tight beneath the first.
      if (rows.length > 0 && !lastRowWasUser) {
        rows.push(<div key={`sep-${id}`} aria-hidden style={{ height: 1, background: 'var(--color-hover)', flexShrink: 0 }} />);
      }
      // A message the owner said by voice (4.18): the daemon's voice paragraph is hidden, a Voice mark says it.
      const said = stripVoiceSuffix(it.text ?? '');
      rows.push(
        <MessageScroller.Item key={id} messageId={id} {...shareItemAttr([it])} style={{ display: 'flex', flexDirection: 'column' }}>
          {frame([it], <UserBubble text={said.text} voice={said.voice} source={it.source} grouped={lastRowWasUser} relayName={relayName} viewerName={it.viewerName} renderText={ext?.plainText} sendState={it.sendState} onRetry={it.sendState === 'failed' && it.localId && ext?.retrySend ? () => ext.retrySend!(it.localId!) : undefined} />)}
        </MessageScroller.Item>,
      );
      lastRowWasUser = true;
      continue;
    }

    // A user-attached image (imageFromUser) belongs with the human's turn: render it RIGHT-
    // aligned on its own row, like a UserBubble — not folded into the flush-left assistant
    // group the way a tool_result screenshot (imageFromUser falsy) is. Its caption, if any, is
    // a separate 'user' text item just above it.
    if (it.kind === 'image' && it.imageFromUser) {
      flushGroup();
      rows.push(
        <MessageScroller.Item key={id} messageId={id} {...shareItemAttr([it])} style={{ display: 'flex', flexDirection: 'column' }}>
          {frame([it], (
            <div style={{ alignSelf: 'flex-end', maxWidth: '85%', paddingBottom: 4 }}>
              <ChatImage src={it.imageUrl ?? ''} alt={it.imageAlt} note={it.imageNote} />
            </div>
          ))}
        </MessageScroller.Item>,
      );
      // Part of the human's turn: a following caption/text send groups with it.
      lastRowWasUser = true;
      continue;
    }

    // A surface's own card for this call (ext.toolCard) wins over everything below,
    // including the same-tool run grouping. Resolved with the same pairing rule as the
    // single-call path: by id, else by adjacency (marked consumed so it doesn't re-render).
    let custom: React.ReactNode | undefined;
    // The items the node below draws, for ext.frame: this one, plus a tool call's paired result.
    let covered: ConvItem[] = [it];
    if (it.kind === 'tool' && ext?.toolCard) {
      const result = it.toolId ? resultById.get(it.toolId) : items[i + 1]?.kind === 'tool-result' ? items[i + 1] : undefined;
      custom = ext.toolCard(it, result);
      if (custom !== undefined && result && !it.toolId) consumed.add(result);
      if (result) covered = [it, result];
    }

    // Look ahead for a run of consecutive same-tool calls (ignoring their interleaved
    // results, which are rendered paired). A run of 2+ collapses into one ToolGroup.
    // AskUserQuestion is excluded — it has live-overlay special-casing below.
    if (custom === undefined && it.kind === 'tool' && it.toolName !== 'AskUserQuestion' && !isReportStatusTool(it.toolName) && !(inboxCards && isInboxSend(it.toolName, it.toolTitle))) {
      const run: ConvItem[] = [it];
      // Tool-result items encountered while scanning the run, IN ENCOUNTER ORDER — used
      // below for en-bloc pairing of toolId-less members (see the `pairs` comment). Not
      // re-derived via items.indexOf() below, so advancing `i` past the run afterward is
      // an O(1) lookup — items.indexOf(run[run.length - 1]) would be an O(n) scan per
      // group (O(n^2) per render), and if `items` ever held a duplicated object reference
      // it could return an EARLIER index, moving `i` backwards into an infinite render loop.
      const runResults: ConvItem[] = [];
      let lastIdx = i;
      for (let j = i + 1; j < items.length; j++) {
        const nxt = items[j];
        if (pageBoundaries.has(nxt)) break;                    // boundary wins over everything
        if (nxt.kind === 'tool-result') {
          // A paired result is transparent to the run. An ORPHAN result (its tool_use fell
          // outside the replay window) renders standalone, so it must not be swallowed by
          // the run's index jump below — end the run before it instead. A toolId-less
          // result (older REST-paged history has no ids at all) has nothing to check
          // against, so it stays transparent here and is paired en bloc (below) when the
          // run's pairs are resolved.
          if (nxt.toolId && !toolIds.has(nxt.toolId)) break;
          runResults.push(nxt);
          lastIdx = j;
          continue;
        }
        if (nxt.kind !== 'tool' || nxt.toolName !== it.toolName) break;
        run.push(nxt);
        lastIdx = j;
      }
      if (run.length > 1) {
        // Resolve each run member's result ONCE: by toolId via `resultById` when it has
        // one (position-independent — correct for both the sequential [T,R,T,R] shape AND
        // the batched [T,T,R,R] shape Claude Code actually emits for parallel same-tool
        // calls: every tool_use block lands in ONE assistant message, all tool_results in
        // the NEXT user message). A toolId-less member (older REST-paged history has no
        // ids at all) has nothing to match by id, so it's paired EN BLOC instead: the k-th
        // toolId-less run member gets the k-th toolId-less result encountered during the
        // scan above — plain items[idx+1] adjacency would wrongly leave every result
        // orphaned except the run's last (all the results trail after both tool_uses in
        // the batched shape), permanently stuck on "running…" with a dead collapse button.
        let toolIdLessSeen = 0;
        const pairs = run.map((t) => ({
          tool: t,
          result: t.toolId ? resultById.get(t.toolId) : runResults[toolIdLessSeen++],
        }));
        const runItems = pairs.flatMap((p) => (p.result ? [p.tool, p.result] : [p.tool]));
        // Keyed by the run's FIRST call (`id`), which stays while the run grows: the key of its
        // last call changed with each new call, and an open call inside lost its scroll position.
        pushMach(id, frame(runItems, <ToolGroup pairs={pairs} onViewFile={onViewFile} />), runItems, pairs);
        // Skip past the run's members; their paired results are skipped by the
        // existing `toolIds.has(...)` guard on the 'tool-result' branch.
        i = lastIdx;
        continue;
      }
    }

    let node: React.ReactNode = null;
    if (custom !== undefined) node = custom;
    // The agent's "Spoken:" line (4.18) is for the voice: the view hides it.
    else if (it.kind === 'assistant') { const t = stripSpokenLine(it.text ?? ''); node = ext?.prose ? ext.prose(t, it) : <AssistantText text={t} />; }
    else if (it.kind === 'image') node = <ChatImage src={it.imageUrl ?? ''} alt={it.imageAlt} note={it.imageNote} />;
    else if (it.kind === 'thinking') node = <Thinking id={uiKeyOf(it)} text={it.text ?? ''} />;
    else if (it.kind === 'tool') {
      const result = it.toolId ? resultById.get(it.toolId) : items[i + 1]?.kind === 'tool-result' ? items[i + 1] : undefined;
      // A result paired by ADJACENCY (neither side has a toolId — the shape REST-paged
      // history always has, since conversation/transcript.ts emits no ids at all) must be
      // marked consumed here. The `toolIds.has(...)` guard on the 'tool-result' branch below
      // can only recognize an id-based pairing, so without this the very same output rendered
      // twice on every REST-paged tool call: once folded into the tool row's "N lines", then
      // again as a stray "Output · N lines" row directly beneath it.
      if (result && !it.toolId) consumed.add(result);
      if (result) covered = [it, result];
      if (it.toolName === 'AskUserQuestion') {
        // While still pending (no tool_result yet) the interactive <AskQuestionCard> below
        // (the live overlay) covers it — node stays null and this item renders nothing here,
        // same as before. Once answered, its tool_result is a REAL, durable part of the
        // transcript (same as any other tool call) — render the collapsed record instead of
        // dropping it forever (the previous behavior: this whole branch used to `continue`
        // unconditionally, which is why an answered question vanished with no trace).
        if (result) {
          let questions: PermissionQuestion[] = [];
          try { questions = JSON.parse(it.toolInput ?? '{}')?.questions ?? []; } catch { /* malformed */ }
          if (questions.length) node = <AnsweredQuestionCard questions={questions} resultText={result.text ?? ''} />;
        }
      } else if (inboxCards && isInboxSend(it.toolName, it.toolTitle) && !result?.isError) {
        // Not machinery: the card it sent, in the turn's column like a report_status card. A failed
        // post stays a tool row (below), so its error is in sight.
        node = <InboxSentCard tool={it} result={result} />;
      } else if (isReportStatusTool(it.toolName) && parseReportStatus(it.toolInput)) {
        // Surface the buried status inline instead of the collapsed tool row: the model's
        // findings/question (report_status summary/ask/blocker) become visible in thread view.
        // The `{ ok: true }` result is already consumed by the pairing logic above, so it won't
        // render a stray row beneath. Falls back to the generic ToolCall when there's no usable
        // content to show.
        // A card the reader closed (×) is skipped outright — not rendered empty — so it leaves
        // no gap in the turn. The wrapper's own null-return is only the safety net for callers
        // that pass no filter.
        if (noticeHidden(notices, reportStatusKey(it.toolInput))) continue;
        node = <DismissableStatusNotice scope={notices?.scope} input={it.toolInput} renderText={ext?.plainText} />;
      } else {
        // Generic machinery — routes through pushMach so consecutive calls share one
        // strip, which folds under one row (ActivityFold).
        // A group of one, not a bare <ToolCall>: a second call of the same tool then grows this
        // same component, and an open call keeps its DOM node and scroll (see ToolGroup).
        pushMach(id, frame(covered, <ToolGroup pairs={[{ tool: it, result }]} onViewFile={onViewFile} />), covered, [{ tool: it, result }]);
        continue;
      }
    } else if (it.kind === 'tool-result') {
      if (it.toolId && toolIds.has(it.toolId)) continue; // already shown paired with its tool
      if (consumed.has(it)) continue;                    // ...or paired by adjacency, above
      if (ext?.hideResult?.(it)) continue;               // ...or a surface hides it outright
      pushMach(id, frame([it], <div style={{ padding: '0 20px' }}><ToolResult item={it} /></div>), [it]);
      continue;
    } else if (it.kind === 'result') node = it === loginItem && ext?.authCard ? ext.authCard : <ResultFooter item={it} login={it === loginItem} />;
    // A system-injected event (background-task completion) that arrived as a `user`-role
    // turn. Deliberately does NOT flushGroup() the way a real `user` turn does: it isn't a
    // new speaker, it's an interruption inside the assistant's own turn — the assistant
    // usually acts on it in the very next block, so breaking the column there would split
    // one continuous turn into two.
    else if (it.kind === 'notice') node = <TaskNotice text={it.text ?? ''} />;
    else if (it.kind === 'system' && it.systemKind === 'model' && it.text) node = <ModelNotice model={it.text} />;
    else if (it.kind === 'system' && it.systemKind === 'voice' && it.voiceWho && it.text) node = <VoiceLine who={it.voiceWho} text={it.text} failed={it.isError} />;
    if (node == null) continue;

    // A non-machinery node closes any open machinery strip first, so the bordered block
    // ends exactly where the prose resumes.
    flushMach(false, it.kind === 'result' && !!it.isError);
    if (!group) group = { key: id, nodes: [] };
    // The group's React key is its FIRST item's key, set once (owner 2026-11-27). It was the
    // LAST item's key, set again on every push, so each new line of a turn that still streams
    // changed the key: React built the whole turn again, and an open tool call lost its scroll
    // position (its open state came back from useToolUIState, its scroll did not). The last
    // item was chosen because a loadOlder() page could merge into the start of a group. That
    // cannot occur now: usePageBoundaries makes each older page its own group, so a group grows
    // only at its end, and its first item keeps the node (and MessageScroller's
    // preserveScrollOnPrepend, which follows DOM node identity) through a page and a new line.
    group.nodes.push(<div key={id} {...shareItemAttr(covered)}>{frame(covered, node)}</div>);
  }
  flushGroup(true);
  return rows;
}
