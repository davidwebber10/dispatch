// One viewer, one colour, everywhere (owner review 2026-12-01): the pointer, the share bar circle and
// name, the sender label on their message (owner side), and the viewer page all use viewerColorOf.
import { describe, expect, it, afterEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import { colorFor, OWNER_COLOR, PRESENCE_COLORS } from './protocol';
import { viewerColorOf } from './colors';
import { cleanWho } from './state';
import { viewerColor } from '../lib/shareViewers';
import { useViewerColorByName } from '../components/share/useViewerColor';
import { peersReducer, NO_PEERS } from '../components/share/OwnerPresence';
import { useShares } from '../stores/shares';
import { sharesFixture } from '../test/shareFixture';

afterEach(() => useShares.setState({ live: {}, started: false }));

describe('viewerColorOf', () => {
  it('is the room colour of the vid: colorFor(vid)', () => {
    for (const vid of ['v1', 'v2', 'k3m9q2wz', 'Jason']) expect(viewerColorOf(vid)).toBe(colorFor(vid));
  });

  it('keeps a colour the room gave when it is one of the room palette', () => {
    const other = PRESENCE_COLORS.find((c) => c !== colorFor('v1'))!;
    expect(viewerColorOf('v1', other)).toBe(other);
    expect(viewerColorOf('v1', other.toUpperCase())).toBe(other);
  });

  it('never takes another colour from a frame: black, the owner blue, a token, junk', () => {
    for (const bad of ['#000000', OWNER_COLOR, 'var(--term-magenta)', 'url(https://evil/x)', 42, null, undefined]) {
      expect(viewerColorOf('v1', bad)).toBe(colorFor('v1'));
    }
  });
});

describe('every place uses it', () => {
  it('the share bar color (lib/shareViewers viewerColor)', () => {
    expect(viewerColor({ vid: 'v2', name: 'Jason' })).toBe(colorFor('v2'));
    expect(viewerColor({ vid: 'v2', name: 'Jason', color: '#000000' } as never)).toBe(colorFor('v2'));
  });

  it('the sender label on the owner side (by name, from the live viewer lists)', () => {
    useShares.setState({ live: { t1: sharesFixture({ interact: { viewers: [{ vid: 'v2', name: 'Jason Detamore' }] } }) }, started: true });
    const { result } = renderHook(() => useViewerColorByName('Jason Detamore'));
    expect(result.current).toBe(colorFor('v2'));
  });

  it('the owner pointer', () => {
    const s = peersReducer(NO_PEERS, { t: 'presence', who: { id: 'v2', name: 'Jason', color: '#000000' }, cursor: { item: '1', fx: 0, fy: 0 }, sel: null, mode: 'interact' }, 1);
    expect(s.v2.who.color).toBe(colorFor('v2'));
  });

  it('the viewer page (cleanWho): a viewer gets the room colour of their id; the owner keeps the owner blue', () => {
    expect(cleanWho({ id: 'v2', name: 'Jason', color: '#000000' })?.color).toBe(colorFor('v2'));
    expect(cleanWho({ id: 'owner', name: 'David', color: OWNER_COLOR })?.color).toBe(OWNER_COLOR);
  });
});
