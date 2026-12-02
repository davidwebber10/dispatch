import { expect, test } from 'vitest';
import { itemsFromEvent, userOrNotice } from './convItems';

// Share a thread live (2026-12-01): a viewer's prompt echo carries meta { source: 'viewer', viewerName }.

test('a viewer echo becomes a user item with source viewer and the name', () => {
  const ev = { type: 'user', message: { role: 'user', content: [{ type: 'text', text: '[Shared viewer Ann] run the tests' }] }, meta: { source: 'viewer', viewerName: 'Ann' } };
  expect(itemsFromEvent(ev, 's1')).toEqual([{ kind: 'user', text: 'run the tests', source: 'viewer', viewerName: 'Ann' }]);
});

test('a string-content viewer echo works too, and text without the mark stays as written', () => {
  const ev = { type: 'user', message: { role: 'user', content: 'hello there' }, meta: { source: 'viewer', viewerName: 'Bo' } };
  expect(itemsFromEvent(ev, 's1')).toEqual([{ kind: 'user', text: 'hello there', source: 'viewer', viewerName: 'Bo' }]);
});

test('a viewer prompt is never classified as a notice', () => {
  const it = userOrNotice('<task-notification>x</task-notification>', 'viewer', undefined, false, 'Ann');
  expect(it?.kind).toBe('user');
});

test('an owner echo keeps no viewer name', () => {
  const ev = { type: 'user', message: { role: 'user', content: 'mine' }, meta: { source: 'user', viewerName: 'Ann' } };
  expect(itemsFromEvent(ev, 's1')[0]).not.toHaveProperty('viewerName');
});
