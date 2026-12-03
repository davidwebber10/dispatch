// Chat — its hooks into the thread view's renderTimeline (components/tabs/chat/ChatView.tsx).
// Chat's log is turned into the ConvItem[] a thread renders by convItems.ts; these are the only
// places Chat draws it differently:
//
//   toolCard — a `mcp__memory__zoom` call is a "recalled" line (RecallLine); a spawn_agent call is
//              the Started card (StartedItem), which opens its thread in place; a thread report
//              and an imported-memories note (carried as REPORT_TOOL / NOTE_TOOL calls) are
//              Chat's WorkCard / NoteCard.
//   prose    — a Dispatch reply draws doc paths and doc links as doc chips for its message's
//              project (ChatProse).
//   frame    — every message gets its scroll id `m<key>` (search jumps, MemorySearch, the report
//              card's own scroll), the search focus outline, and, on a user message, the project
//              label and the voice mark above the bubble and the file chips under it. A voice
//              work request has its talk folded under the bubble (VoiceTalk).

import { useMemo, useRef, type ReactNode } from 'react';
import { ToolCallsScope, CHAT_TOOL_CALLS_ID } from '../../lib/toolCallsMode';
import { MessageScroller } from '@shadcn/react/message-scroller';
import { renderTimeline, usePageBoundaries, type TimelineExtensions } from '../tabs/chat/ChatView';
import { useEndless } from '../../stores/endless';
import { endlessMediaUrl } from '../../api/client';
import type { ConvItem, EndlessMessage } from '../../api/types';
import { toConvItems, chatIndexOf, pairEchoes, isImageMedia, ZOOM_TOOL, REPORT_TOOL, NOTE_TOOL } from './convItems';
import { SPAWN_TOOL } from './spawn';
import { StartedItem } from './StartedItem';
import { CardOpenContext, ChatProse, FileChip, NoteCard, ProjectLabel, RecallLine, VoiceMark, VoiceTalk, WorkCard, isVoiceMessage, mediaDisplayName } from './EndlessMessageRow';

/** One drawn unit: an anchor per message it shows, the focus outline, and a user message's label and files. */
function ChatFrame({ keys, focused, user, children }: { keys: number[]; focused: boolean; user: EndlessMessage | null; children: ReactNode }) {
  const files = user ? user.media.filter((name) => !isImageMedia(name)) : [];
  const [first, ...rest] = keys;
  const body = (
    <div data-endless-i={first} style={{ position: 'relative', display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0, borderRadius: 'var(--radius-md)', outline: focused ? '1px solid var(--color-accent)' : 'none', outlineOffset: 4 }}>
      {/* A spoken message: the voice mark, on one line with the project label when there is one. */}
      {isVoiceMessage(user) ? (
        <div style={{ alignSelf: 'flex-end', display: 'flex', alignItems: 'center', gap: 6 }}>
          <VoiceMark />
          {user?.projectName && <ProjectLabel name={user.projectName} />}
        </div>
      ) : user?.projectName && <ProjectLabel name={user.projectName} />}
      {children}
      {/* A voice work request: the bubble above is the brief, and the talk is folded here. */}
      {user && isVoiceMessage(user) && <VoiceTalk m={user} />}
      {files.length > 0 && (
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
          {files.map((name) => <FileChip key={name} name={mediaDisplayName(name)} href={endlessMediaUrl(name)} />)}
        </div>
      )}
      {/* A unit that shows several messages (a same-tool run) is reachable by each one's id. The
          later ids are overlays the size of the unit, NOT wrappers around it: a wrapper added when
          the run grows would move the unit to a new parent, and React would rebuild it, which
          closed the reader's open tool call and reset its scroll (2026-11-27). */}
      {rest.map((key) => (
        <MessageScroller.Item key={key} messageId={`m${key}`} aria-hidden="true" style={{ position: 'absolute', inset: 0, pointerEvents: 'none' }} />
      ))}
    </div>
  );
  if (first === undefined) return body;
  return <MessageScroller.Item messageId={`m${first}`} style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>{body}</MessageScroller.Item>;
}

/** Chat's renderTimeline extensions for this window of messages and search focus. */
export function chatTimeline(messages: EndlessMessage[], focus: number | null): TimelineExtensions {
  const byI = new Map(messages.map((m) => [m.i, m]));
  const callOf = new Map<number, number>(); // echo.i -> its call's i
  for (const [tool, echo] of pairEchoes(messages)) callOf.set(echo.i, tool);
  const msgOf = (item: ConvItem | undefined) => {
    const at = item ? chatIndexOf(item) : null;
    return at ? byI.get(at.i) : undefined;
  };
  return {
    toolCard: (tool, result) => {
      const m = msgOf(tool);
      if (!m) return undefined;
      if (tool.toolName === REPORT_TOOL) return <WorkCard m={m} />;
      if (tool.toolName === NOTE_TOOL) return <NoteCard m={m} />;
      if (ZOOM_TOOL.test(m.text)) return <RecallLine tool={m} />;
      if (SPAWN_TOOL.test(m.text)) return <StartedItem tool={m} echo={msgOf(result)} />;
      return undefined;
    },
    prose: (_text, item) => {
      const m = msgOf(item);
      return m ? <ChatProse m={m} /> : undefined;
    },
    frame: (items, node) => {
      const at = items.map(chatIndexOf).filter((x): x is { i: number; piece: number | null } => x !== null);
      // An image of a user message is not a row of its own: its message's id sits on the bubble.
      const keys = [...new Set(at.filter((x) => x.piece === null).map((x) => callOf.get(x.i) ?? x.i))];
      const focused = focus !== null && at.some((x) => x.i === focus);
      const first = items[0];
      const user = first.kind === 'user' ? msgOf(first) ?? null : null;
      return <ChatFrame keys={keys} focused={focused} user={user}>{node}</ChatFrame>;
    },
    // A search jump to a call inside a folded strip opens the strip, so the call's anchor exists.
    foldOpen: (items) => focus !== null && items.some((it) => chatIndexOf(it)?.i === focus),
  };
}

const noFile = () => {};

/** Chat's message list: its log drawn through the thread view's renderTimeline. */
export function ChatTimeline({ messages, focus }: { messages: EndlessMessage[]; focus: number | null }) {
  const items = useMemo(() => toConvItems(messages), [messages]);
  // loadOlder() page starts, as group boundaries (see usePageBoundaries).
  const pageBoundaries = usePageBoundaries(items);
  // Chat's turn still runs: the strip at the end stays live between two calls (activityFold.tsx).
  const turnRunning = useEndless((s) => s.turn.status === 'running');
  const ext = useMemo(() => ({ ...chatTimeline(messages, focus), turnRunning }), [messages, focus, turnRunning]);
  const cardOpen = useRef(new Map<string, boolean>()).current;
  // The provider draws no element: the rows stay direct children of MessageScroller.Content.
  return <ToolCallsScope threadId={CHAT_TOOL_CALLS_ID}><CardOpenContext.Provider value={cardOpen}>{renderTimeline(items, noFile, pageBoundaries, undefined, null, undefined, ext)}</CardOpenContext.Provider></ToolCallsScope>;
}
