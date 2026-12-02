import { describe, expect, test } from 'vitest';
import { viewerMessage, viewerNameOf } from './viewer-prefix.js';

describe('viewer prefix', () => {
  test('the delivered text starts with [Shared viewer <name>] ', () => {
    expect(viewerMessage('Ana', 'hi there')).toBe('[Shared viewer Ana] hi there');
  });
  test('the name reads back from a string or a first text block', () => {
    expect(viewerNameOf('[Shared viewer Ana Li] hi')).toBe('Ana Li');
    expect(viewerNameOf([{ type: 'text', text: '[Shared viewer Bo] x' }])).toBe('Bo');
    expect(viewerNameOf('hello')).toBeNull();
    expect(viewerNameOf(undefined)).toBeNull();
  });
  test('a ] in the name cannot end the prefix early', () => {
    const m = viewerMessage('A]B', 'x');
    expect(viewerNameOf(m)).toBe('AB');
  });
});
