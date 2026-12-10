import { createContext, createElement, useContext, useMemo, type ReactNode } from 'react';
import { useSettings } from '../stores/settings';

/**
 * Tool calls in a Pretty view (owner 2026-11-28): Hidden (the default: a strip of calls folds into one summary
 * line) or Shown (every fold and group open, so each call shows as its one compact row: icon, name, summary,
 * status). Shown does not open a call's input and output (owner: "that's too much"); a tap on a row opens that
 * one call, in both modes. Settings holds the default; a thread may hold its own choice (stores/settings.ts).
 *
 * `epoch`: each switch of a thread's mode gives a new epoch, and the open state of a row, a group or a fold
 * is kept per epoch (hooks/useToolUIState.ts). So a switch applies to every row, also the rows the reader
 * opened or closed before it. The epochs live in this module, by thread, so a view that mounts again keeps
 * the rows the reader set since the last switch.
 */
/** Chat's key in the thread map: Chat has no thread id. */
export const CHAT_TOOL_CALLS_ID = 'chat';

export interface ToolCallsView { shown: boolean; epoch: number }
const Ctx = createContext<ToolCallsView>({ shown: false, epoch: 0 });
const epochs = new Map<string, { shown: boolean; epoch: number }>();

/** The mode a thread shows: its own choice, else the default. */
export function useThreadToolCallsShown(threadId: string | null | undefined): boolean {
  return useSettings((s) => (threadId ? s.toolCallsThreads[threadId] : undefined) ?? s.toolCallsDefault) === 'shown';
}

/** The view of one thread. Idempotent per (thread, mode), so a second render or a second view gives the same epoch. */
export function toolCallsViewOf(threadId: string, shown: boolean): ToolCallsView {
  const cur = epochs.get(threadId);
  if (!cur) { epochs.set(threadId, { shown, epoch: 0 }); return { shown, epoch: 0 }; }
  if (cur.shown !== shown) { cur.shown = shown; cur.epoch += 1; }
  return { shown, epoch: cur.epoch };
}

/**
 * Wrap a Pretty view's timeline: its rows then follow the thread's mode. Without it a row is Hidden.
 * `shown`: the mode given by the page in place of this browser's choice (the share viewer follows the owner's).
 */
export function ToolCallsScope({ threadId, shown: given, children }: { threadId: string | null | undefined; shown?: boolean; children: ReactNode }) {
  const own = useThreadToolCallsShown(threadId);
  const shown = given ?? own;
  const epoch = threadId ? toolCallsViewOf(threadId, shown).epoch : 0;
  const value = useMemo(() => ({ shown: !!threadId && shown, epoch }), [threadId, shown, epoch]);
  return createElement(Ctx.Provider, { value }, children);
}

export const useToolCallsView = (): ToolCallsView => useContext(Ctx);
