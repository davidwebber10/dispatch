import { expect, test } from 'vitest';
import { viewerColor, viewerInitials } from './shareViewers';
import { colorFor } from '../share/protocol';

test('initials: first and last word, one letter for one word', () => {
  expect(viewerInitials('Ann Lee')).toBe('AL');
  expect(viewerInitials('bo')).toBe('B');
  expect(viewerInitials('  Mary Jane Watson ')).toBe('MW');
  expect(viewerInitials('')).toBe('?');
});

test('a viewer keeps one color: the room colour of their vid (share/colors.ts), whatever the row says', () => {
  const a = viewerColor({ vid: 'v1', name: 'Ann' });
  expect(a).toBe(viewerColor({ vid: 'v1', name: 'Ann' }));
  expect(a).toBe(colorFor('v1'));
  expect(viewerColor({ vid: 'v1', name: 'Ann', color: 'var(--color-accent)' } as never)).toBe(colorFor('v1'));
});
