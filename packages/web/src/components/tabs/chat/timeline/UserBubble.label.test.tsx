// Owner 2026-11-29: the owner's own bubble has no "YOU" label above it, in Chat and in every thread
// view (they all draw UserBubble). Another speaker keeps its label: a turn sent by the coordinator
// still reads "VIA <name>".
import { render, screen } from '@testing-library/react';
import { expect, test } from 'vitest';
import { UserBubble } from './leaves';
import { PendingUserRow } from '../../../endless/EndlessMessageRow';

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

test("a shared viewer's prompt reads FROM <name>, also in a run", () => {
  render(<><UserBubble text="mine" /><UserBubble text="can you check the tests?" source="viewer" viewerName="Ann" grouped /></>);
  expect(screen.getByText(/FROM ANN/)).toBeTruthy();
  expect(screen.queryByText(/VIA/)).toBeNull();
});
