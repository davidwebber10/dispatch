// Owner 2026-12-01: selected text in the owner's own bubble showed no highlight. The global
// ::selection is the accent at 25%, which does not show on the accent-filled bubble. The bubble
// carries `on-accent-select`, and theme.css gives that class an inverted (on-accent) selection.
import fs from 'node:fs';
import path from 'node:path';
import { render, screen } from '@testing-library/react';
import { expect, test } from 'vitest';
import { UserBubble } from './leaves';
import { PendingUserRow } from '../../../endless/EndlessMessageRow';

test("the owner's accent bubble carries the on-accent selection class", () => {
  render(<UserBubble text="ship it" />);
  expect(screen.getByTestId('user-bubble').classList.contains('on-accent-select')).toBe(true);
});

test("Chat's own message row carries it too", () => {
  render(<PendingUserRow text="hello Chat" projectName={null} images={[]} />);
  expect(screen.getByTestId('user-bubble').classList.contains('on-accent-select')).toBe(true);
});

test('a coordinator-sent bubble (elevated, not accent) keeps the global selection', () => {
  render(<UserBubble text="relayed" source="coordinator" relayName="Chat" />);
  expect(screen.getByTestId('user-bubble').classList.contains('on-accent-select')).toBe(false);
});

test('theme.css gives the class a selection that is not accent-tinted, for its own text and its children', () => {
  const css = fs.readFileSync(path.resolve(__dirname, '../../../../theme.css'), 'utf8');
  const rule = css.match(/\.on-accent-select\.on-accent-select::selection,\s*\.on-accent-select\.on-accent-select ::selection\s*\{([^}]*)\}/);
  expect(rule, 'the on-accent selection rule').toBeTruthy();
  expect(rule![1]).toMatch(/background:\s*var\(--color-on-accent\)/);
  expect(rule![1]).toMatch(/color:\s*var\(--color-accent\)/);
});
