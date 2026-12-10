// Owner 2026-11-29: the owner's own bubble has no "YOU" label above it, in Chat and in every thread
// view (they all draw UserBubble). Another speaker keeps its label: a turn sent by the coordinator
// still reads "VIA <name>".
import { colorFor } from '../../../../share/protocol';
import { render, screen } from '@testing-library/react';
import { expect, test } from 'vitest';
import { UserBubble } from './leaves';
import { PendingUserRow } from '../../../endless/EndlessMessageRow';
import { useShares } from '../../../../stores/shares';
import { shareFixture } from '../../../../test/shareFixture';

test("the owner's own bubble has no YOU label", () => {
  render(<UserBubble text="ship it" />);
  expect(screen.getByTestId('user-bubble').textContent).toBe('ship it');
  expect(screen.queryByText('YOU')).toBeNull();
});

test("a bubble tagged as the owner's (source user) has no YOU label either, also in a run", () => {
  render(<><UserBubble text="first" source="user" /><UserBubble text="second" source="user" grouped /></>);
  expect(screen.getAllByTestId('user-bubble')).toHaveLength(2);
  expect(screen.queryByText('YOU')).toBeNull();
});

test('a turn the coordinator sent keeps its VIA label', () => {
  render(<UserBubble text="relayed" source="coordinator" relayName="Chat" />);
  expect(screen.getByText(/VIA CHAT/)).toBeTruthy();
  expect(screen.queryByText('YOU')).toBeNull();
});

test("Chat's own message row (EndlessMessageRow) has no YOU label", () => {
  render(<PendingUserRow text="hello Chat" projectName={null} images={[]} />);
  expect(screen.getByTestId('user-bubble').textContent).toBe('hello Chat');
  expect(screen.queryByText('YOU')).toBeNull();
});

test("a shared viewer's message is a human bubble: their name and initials dot in their color, a plain raised surface with no border, also in a run", () => {
  useShares.setState({ live: { t1: { interact: null, view: shareFixture({ viewers: [{ vid: 'v1', name: 'Ann Lee' }] }) } }, started: true });
  render(<><UserBubble text="mine" /><UserBubble text="can you check the tests?" source="viewer" viewerName="Ann Lee" grouped /></>);
  // The owner's own message keeps the normal user bubble.
  expect(screen.getByTestId('user-bubble').textContent).toBe('mine');
  const bubble = screen.getByTestId('viewer-bubble');
  expect(bubble.textContent).toBe('can you check the tests?');
  expect(bubble.style.background).toBe('var(--color-elevated)');
  expect(bubble.style.border === '' || bubble.style.border.startsWith('none')).toBe(true);
  expect(bubble.style.color).toBe('var(--color-text-primary)');
  const sender = screen.getByTestId('viewer-sender');
  expect(sender.textContent).toBe('ALAnn Lee');
  // The one viewer colour (share/colors.ts): the colour of Ann's pointer and her share bar circle.
  const css = (c: string) => { const el = document.createElement('span'); el.style.color = c; return el.style.color; };
  expect(sender.style.color).toBe(css(colorFor('v1')));
  expect(screen.queryByText(/FROM/)).toBeNull();
  expect(screen.queryByText(/VIA/)).toBeNull();
  useShares.setState({ live: {}, started: false });
});

test("a viewer who is not in a live share's list gets the accent", () => {
  render(<UserBubble text="hi" source="viewer" viewerName="Bo" />);
  expect(screen.getByTestId('viewer-sender').style.color).toBe('var(--color-accent)');
});
