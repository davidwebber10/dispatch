import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { CLAIM_DEBOUNCE_MS, createClaimer, fitScale, scaledFontSize } from './ptySizeFollow';

describe('fitScale', () => {
  test('a wider pty scales down to fit the width', () => {
    expect(fitScale({ cols: 200, rows: 20 }, { cols: 50, rows: 40 })).toBeCloseTo(0.25);
  });
  test('a taller pty scales down to fit the height', () => {
    expect(fitScale({ cols: 40, rows: 60 }, { cols: 200, rows: 30 })).toBeCloseTo(0.5);
  });
  test('a smaller pty is shown at normal size, never stretched', () => {
    expect(fitScale({ cols: 40, rows: 20 }, { cols: 200, rows: 50 })).toBe(1);
  });
});

describe('scaledFontSize', () => {
  test('rounds down to a quarter pixel and never goes under 2 px', () => {
    expect(scaledFontSize(13, 0.5)).toBe(6.5);
    expect(scaledFontSize(13, 0.33)).toBe(4.25);
    expect(scaledFontSize(13, 0.01)).toBe(2);
    expect(scaledFontSize(13, 1)).toBe(13);
  });
});

describe('createClaimer (debounce)', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  test('a burst of activity makes ONE claim, CLAIM_DEBOUNCE_MS after the first signal', () => {
    const claim = vi.fn();
    const c = createClaimer(claim);
    c.poke(); vi.advanceTimersByTime(50); c.poke(); c.poke();
    expect(claim).not.toHaveBeenCalled();
    vi.advanceTimersByTime(CLAIM_DEBOUNCE_MS - 50);
    expect(claim).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1000);
    expect(claim).toHaveBeenCalledTimes(1);
    c.poke(); vi.advanceTimersByTime(CLAIM_DEBOUNCE_MS);
    expect(claim).toHaveBeenCalledTimes(2);
  });

  test('cancel drops a pending claim; nothing runs on a timer by itself', () => {
    const claim = vi.fn();
    const c = createClaimer(claim);
    vi.advanceTimersByTime(10_000);
    c.poke(); c.cancel();
    vi.advanceTimersByTime(10_000);
    expect(claim).not.toHaveBeenCalled();
  });
});
