/**
 * The tick (4.18): a soft local sound when the session goes from `hearing` to `thinking`, so the owner
 * knows at once that the voice heard him. No model, no cost, no sound file: a short sine with a
 * quick fade, about 40 ms, quiet. It plays on the session's AudioContext, which the Talk tap made
 * (iOS lets a context that a tap started play later). No context: no tick.
 */
export const TICK_MS = 40;

export function playTick(ctx: AudioContext | null): void {
  if (!ctx) return;
  try {
    const t = ctx.currentTime;
    const end = t + TICK_MS / 1000;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(1320, t);
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime(0.06, t + 0.004);
    gain.gain.exponentialRampToValueAtTime(0.0001, end);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(t);
    osc.stop(end + 0.01);
  } catch { /* a closed or odd context: no tick, the session goes on */ }
}
