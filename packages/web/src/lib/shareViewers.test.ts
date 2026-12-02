import { expect, test } from 'vitest';
import { viewerColor, viewerInitials } from './shareViewers';

test('initials: first and last word, one letter for one word', () => {
  expect(viewerInitials('Ann Lee')).toBe('AL');
  expect(viewerInitials('bo')).toBe('B');
  expect(viewerInitials('  Mary Jane Watson ')).toBe('MW');
  expect(viewerInitials('')).toBe('?');
});

test('a viewer keeps one color, a token; a row with its own color keeps it', () => {
  const a = viewerColor({ vid: 'v1', name: 'Ann' });
  expect(a).toBe(viewerColor({ vid: 'v1', name: 'Ann' }));
  expect(a).toMatch(/^var\(--/);
  expect(viewerColor({ vid: 'v1', name: 'Ann', color: 'var(--color-accent)' } as never)).toBe('var(--color-accent)');
});
