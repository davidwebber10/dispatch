// The owner's chat draws a name row on every message only while the thread has a live share (owner
// 2026-12-02); with no share it looks exactly as today.
import { render, screen, cleanup, act } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { UserBubble } from '../tabs/chat/timeline/leaves';
import { useShares } from '../../stores/shares';
import { shareFixture } from '../../test/shareFixture';
import { OwnerNameRows } from './OwnerNameRows';

afterEach(() => { cleanup(); useShares.setState({ live: {}, started: true }); });

test('no live share: no name row above my message', () => {
  useShares.setState({ live: {}, started: true });
  render(<OwnerNameRows terminalId="t1"><UserBubble text="mine" /></OwnerNameRows>);
  expect(screen.queryByTestId('viewer-sender')).toBeNull();
});

test('a live share (either link): "You" above my message; it goes when the share ends', () => {
  useShares.setState({ live: { t1: { interact: null, view: shareFixture() } }, started: true });
  render(<OwnerNameRows terminalId="t1"><UserBubble text="mine" /></OwnerNameRows>);
  expect(screen.getByTestId('viewer-sender').textContent).toBe('YYou');
  act(() => { useShares.setState({ live: {}, started: true }); });
  expect(screen.queryByTestId('viewer-sender')).toBeNull();
});

test("another thread's share changes nothing here", () => {
  useShares.setState({ live: { t2: { interact: null, view: shareFixture({ terminalId: 't2' }) } }, started: true });
  render(<OwnerNameRows terminalId="t1"><UserBubble text="mine" /></OwnerNameRows>);
  expect(screen.queryByTestId('viewer-sender')).toBeNull();
});
