// The reveal pacing of streamed prose, shared by the owner's chat (useChatSocket.ts, the delta flush) and the share
// viewer page (share/useRevealedLive.ts), so both show live text at the same pace. No imports: the viewer bundle
// (scripts/check-share-bundle.mjs) takes it as it is.

/** Reveal pacing for streamed prose (assistant/thinking text). Confirmed via
 * instrumented reproduction that neither the ws client nor the daemon buffer
 * stream_event deltas (structured-socket.ts forwards onmessage synchronously;
 * the daemon's readline/emit/ws.send chain has no timers or queues) — the CLI
 * itself delivers text in bursts of roughly a sentence every several hundred ms
 * rather than a steady per-token trickle. Snapping straight to each burst reads
 * as choppy pop-in even though the render itself is cheap (no dropped frames).
 * Each frame closes CATCHUP of the remaining gap (min 1 char), so a typical
 * ~100-char burst reveals over ~150-250ms — smoothed, but never far behind the
 * data that already arrived. Tool-call JSON isn't prose and stays un-animated. */
export const REVEAL_CATCHUP = 0.3;

/** How much of a text of `targetLen` characters shows on the next frame, from `revealed` now. */
export function nextRevealed(revealed: number, targetLen: number): number {
  const gap = targetLen - revealed;
  return gap <= 0 ? targetLen : revealed + Math.max(1, Math.ceil(gap * REVEAL_CATCHUP));
}
