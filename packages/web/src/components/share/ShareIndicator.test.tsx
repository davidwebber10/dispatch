import { render, screen } from '@testing-library/react';
import { expect, test } from 'vitest';
import { ShareIndicator } from './ShareIndicator';

test('nobody in: a grey 0 and a still eye', () => {
  render(<ShareIndicator viewers={0} live />);
  const m = screen.getByTestId('share-indicator');
  expect(m.textContent).toBe('0');
  expect(m.dataset.state).toBe('empty');
  expect(m.style.color).toBe('var(--color-text-tertiary)');
  expect(m.querySelector('.share-indicator-breathe')).toBeNull();
});

test('people in: green with the count, and the eye breathes', () => {
  render(<ShareIndicator viewers={3} live />);
  const m = screen.getByTestId('share-indicator');
  expect(m.textContent).toBe('3');
  expect(m.style.color).toBe('var(--color-status-green)');
  expect(m.querySelector('.share-indicator-breathe')).not.toBeNull();
  expect(m.getAttribute('aria-label')).toBe('Shared live: 3 viewers');
});

test('a waiting prompt turns it amber; offline dims it', () => {
  render(<ShareIndicator viewers={1} live={false} waiting />);
  const m = screen.getByTestId('share-indicator');
  expect(m.style.color).toBe('var(--color-status-amber)');
  expect(m.style.opacity).toBe('0.5');
  expect(m.getAttribute('aria-label')).toBe('Shared live: 1 viewer, a prompt waits for you, offline');
});

test('the breathing stops under reduced motion (the style says so)', () => {
  render(<ShareIndicator viewers={1} live />);
  const css = document.head.querySelector('style[data-share="indicator"]')?.textContent ?? '';
  expect(css).toMatch(/prefers-reduced-motion: reduce\) \{ \.share-indicator-breathe \{ animation: none/);
  expect(css).toMatch(/2\.4s/);
});
