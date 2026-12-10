import { describe, test, expect } from 'vitest';
import { HARNESSES, harnessLabel } from '../../src/providers/catalog.js';

describe('harnessLabel', () => {
  test('every catalog type reads as its catalog label', () => {
    for (const h of HARNESSES) expect(harnessLabel(h.type)).toBe(h.label);
  });

  test('an unknown type reads as itself', () => {
    expect(harnessLabel('something-new')).toBe('something-new');
  });
});
