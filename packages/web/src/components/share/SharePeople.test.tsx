import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { MAX_CIRCLES, PANEL_TICK_MS, PHONE_MAX_CIRCLES, SharePeople, pickVisible, type PersonView } from './SharePeople';

const T0 = 1_700_000_000_000;
const person = (id: string, over: Partial<PersonView> = {}): PersonView => ({
  id, name: id.toUpperCase(), color: 'var(--term-cyan)', mode: 'interact', draft: null, visible: true, lastActiveAt: T0, leftAt: null, ...over,
});
const circle = (id: string) => screen.getAllByTestId('share-bar-person').find((b) => b.dataset.person === id)!;

beforeEach(() => { vi.useFakeTimers({ now: T0 }); });
afterEach(() => { vi.useRealTimers(); });

describe('SharePeople: dots and panel', () => {
  it('three dots show over a person while their draft is not empty, and go when it is empty', () => {
    const { rerender } = render(<SharePeople people={[person('jo', { draft: 'can you' }), person('kim')]} />);
    expect(within(circle('jo')).getByTestId('share-typing-dots').children).toHaveLength(3);
    expect(within(circle('kim')).queryByTestId('share-typing-dots')).toBeNull();
    expect(circle('jo').getAttribute('aria-label')).toBe('JO, typing');
    rerender(<SharePeople people={[person('jo'), person('kim')]} />);
    expect(screen.queryByTestId('share-typing-dots')).toBeNull();
  });

  it('a click opens the panel with the live text; it updates as they type; the dots hide while it is open', () => {
    const { rerender } = render(<SharePeople people={[person('jo', { draft: 'can you' })]} />);
    fireEvent.click(circle('jo'));
    const panel = screen.getByTestId('share-person-panel');
    expect(within(panel).getByTestId('share-person-text').textContent).toBe('can you');
    expect(within(panel).getByTestId('share-person-typing').textContent).toContain('is typing');
    expect(screen.queryByTestId('share-typing-dots')).toBeNull();
    expect(circle('jo').getAttribute('aria-expanded')).toBe('true');
    rerender(<SharePeople people={[person('jo', { draft: 'can you add a test' })]} />);
    expect(screen.getByTestId('share-person-text').textContent).toBe('can you add a test');
    expect(screen.getByTestId('share-person-meta').textContent).toBe('Interact link · Only you see this.');
  });

  it('one panel at a time; a second click, Esc or a click outside closes it', () => {
    render(<div><span data-testid="outside">x</span><SharePeople people={[person('jo'), person('kim', { mode: 'view' })]} /></div>);
    fireEvent.click(circle('jo'));
    fireEvent.click(circle('kim'));
    expect(screen.getAllByTestId('share-person-panel')).toHaveLength(1);
    expect(screen.getByTestId('share-person-text').textContent).toBe('Not typing.');
    expect(screen.getByTestId('share-person-meta').textContent).toBe('View only link: cannot send messages.');
    fireEvent.click(circle('kim'));
    expect(screen.queryByTestId('share-person-panel')).toBeNull();
    fireEvent.click(circle('jo'));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('share-person-panel')).toBeNull();
    expect(document.activeElement).toBe(circle('jo'));
    fireEvent.click(circle('jo'));
    fireEvent.pointerDown(screen.getByTestId('outside'));
    expect(screen.queryByTestId('share-person-panel')).toBeNull();
  });

  it('keyboard: the circles are buttons; Enter opens (a native button click)', () => {
    render(<SharePeople people={[person('jo')]} />);
    const b = circle('jo');
    expect(b.tagName).toBe('BUTTON');
    b.focus();
    fireEvent.click(b); // Enter on a focused button fires click
    expect(screen.getByTestId('share-person-panel')).toBeTruthy();
  });

  it('the panel closes by itself when they send (the clear signal); a pause keeps the last text', () => {
    function Host() {
      const [people, setPeople] = useState([person('jo', { draft: 'run the tests' })]);
      const [sig, setSig] = useState<{ id: string; n: number } | undefined>();
      return (
        <>
          <button type="button" onClick={() => setPeople([person('jo')])}>pause</button>
          <button type="button" onClick={() => { setPeople([person('jo')]); setSig({ id: 'jo', n: 1 }); }}>send</button>
          <SharePeople people={people} clearSignal={sig} />
        </>
      );
    }
    render(<Host />);
    fireEvent.click(circle('jo'));
    fireEvent.click(screen.getByText('pause'));
    expect(screen.getByTestId('share-person-text').textContent).toBe('run the tests');
    expect(screen.queryByTestId('share-person-typing')).toBeNull();
    fireEvent.click(circle('jo')); fireEvent.click(circle('jo')); // still open
    fireEvent.click(screen.getByText('send'));
    expect(screen.queryByTestId('share-person-panel')).toBeNull();
  });
});

describe('SharePeople: viewing now and last active', () => {
  it('"Viewing now" while their page is visible and focused, else "Last active N min ago", which updates', () => {
    render(<SharePeople people={[person('jo', { visible: true }), person('kim', { visible: false, lastActiveAt: T0 - 4 * 60_000 })]} />);
    expect(circle('jo').getAttribute('aria-label')).toBe('JO, viewing now');
    fireEvent.click(circle('jo'));
    expect(screen.getByTestId('share-person-activity').textContent).toBe('Viewing now');
    fireEvent.click(circle('kim'));
    expect(screen.getByTestId('share-person-activity').textContent).toBe('Last active 4 min ago');
    act(() => { vi.advanceTimersByTime(PANEL_TICK_MS * 4); });
    expect(screen.getByTestId('share-person-activity').textContent).toBe('Last active 5 min ago');
  });

  it('a person who left stays dimmed with "Left N min ago" and no text', () => {
    render(<SharePeople people={[person('ann', { leftAt: T0 - 10 * 60_000, visible: false })]} />);
    expect(circle('ann').dataset.left).toBe('1');
    expect(circle('ann').getAttribute('aria-label')).toBe('ANN, left 10 min ago');
    fireEvent.click(circle('ann'));
    expect(screen.getByTestId('share-person-activity').textContent).toBe('Left 10 min ago');
    expect(screen.getByTestId('share-person-text').textContent).toBe('Not typing.');
  });
});

describe('SharePeople: many people, your own circle, phone', () => {
  it(`${MAX_CIRCLES} circles and "+N"; a typist always stays visible; +N lists the rest`, () => {
    const people = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map((id) => person(id, { draft: id === 'h' ? 'hi' : null }));
    render(<SharePeople people={people} />);
    const ids = screen.getAllByTestId('share-bar-person').map((b) => b.dataset.person);
    expect(ids).toEqual(['a', 'b', 'c', 'd', 'h', 'owner']);
    const more = screen.getByTestId('share-people-more-button');
    expect(more.textContent).toBe('+3');
    fireEvent.click(more);
    const rows = screen.getAllByTestId('share-people-more-row');
    expect(rows.map((r) => r.textContent?.slice(0, 1))).toEqual(['E', 'F', 'G']);
    fireEvent.click(rows[1]);
    expect(screen.getByTestId('share-person-panel').getAttribute('aria-label')).toBe('F');
  });

  it('pickVisible: people who left go first into +N; more typists than slots all show', () => {
    const ps = [person('a', { leftAt: 1 }), person('b'), person('c', { draft: 'x' }), person('d', { draft: 'y' })];
    expect(pickVisible(ps, 2).shown.map((p) => p.id)).toEqual(['c', 'd']);
    expect(pickVisible(ps, 3).shown.map((p) => p.id)).toEqual(['b', 'c', 'd']);
    expect(pickVisible(ps, 1).shown.map((p) => p.id)).toEqual(['c', 'd']);
  });

  it('your circle opens one switch "Viewers see me type" that drives the owner setting; the eye shows the state', () => {
    const onToggle = vi.fn();
    const { rerender } = render(<SharePeople people={[]} owner={{ on: false, onToggle }} />);
    expect(screen.getByTestId('share-owner-eye').dataset.on).toBe('0');
    fireEvent.click(circle('owner'));
    const sw = screen.getByTestId('share-typing-toggle');
    expect(sw.getAttribute('role')).toBe('switch');
    expect(sw.getAttribute('aria-checked')).toBe('false');
    expect(sw.textContent).toContain('Viewers see me type');
    fireEvent.click(sw);
    expect(onToggle).toHaveBeenCalledTimes(1);
    rerender(<SharePeople people={[]} owner={{ on: true, onToggle }} />);
    expect(screen.getByTestId('share-typing-toggle').getAttribute('aria-checked')).toBe('true');
    expect(screen.getByTestId('share-owner-eye').dataset.on).toBe('1');
  });

  it('no switch without an owner composer (a CLI thread)', () => {
    render(<SharePeople people={[]} />);
    fireEvent.click(circle('owner'));
    expect(screen.queryByTestId('share-owner-menu')).toBeNull();
    expect(screen.queryByTestId('share-owner-eye')).toBeNull();
  });

  it(`phone: ${PHONE_MAX_CIRCLES} circles, and the panel is a sheet`, () => {
    render(<SharePeople sheet people={['a', 'b', 'c', 'd', 'e'].map((id) => person(id))} />);
    expect(screen.getAllByTestId('share-bar-person')).toHaveLength(PHONE_MAX_CIRCLES + 1);
    expect(screen.getByTestId('share-people-more-button').textContent).toBe('+2');
    fireEvent.click(circle('a'));
    expect(screen.getByTestId('share-person-panel').dataset.sheet).toBe('1');
  });
});

describe('SharePeople on the viewer page (2026-12-02)', () => {
  it('no "You" owner circle when `me` is off; a self person shows You, with no live text', () => {
    render(<SharePeople me={false} people={[person('jo'), person('ana', { self: true })]} />);
    expect(screen.getAllByTestId('share-bar-person').map((b) => b.dataset.person)).toEqual(['jo', 'ana']);
    expect(within(circle('ana')).getByTestId('share-bar-avatar').textContent).toBe('You');
    fireEvent.click(circle('ana'));
    const panel = screen.getByTestId('share-person-panel');
    expect(panel.getAttribute('aria-label')).toBe('You');
    expect(within(panel).queryByTestId('share-person-text')).toBeNull();
  });

  it('the self circle always shows and does not count toward the phone limit', () => {
    const many = ['a', 'b', 'c', 'd'].map((id) => person(id));
    const { shown, rest } = pickVisible([...many, person('me', { self: true })], PHONE_MAX_CIRCLES);
    expect(shown.map((p) => p.id)).toEqual(['a', 'b', 'c', 'me']);
    expect(rest.map((p) => p.id)).toEqual(['d']);
  });

  it('a person can carry their own status and note lines', () => {
    render(<SharePeople me={false} people={[person('owner', { status: 'Offline', visible: false, note: 'Owner of this thread.' })]} />);
    fireEvent.click(circle('owner'));
    expect(screen.getByTestId('share-person-activity').textContent).toBe('Offline');
    expect(screen.getByTestId('share-person-meta').textContent).toBe('Owner of this thread.');
    expect(circle('owner').getAttribute('aria-label')).toBe('OWNER, offline');
  });
});
