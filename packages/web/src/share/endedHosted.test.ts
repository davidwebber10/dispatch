// The viewer page words the hosted relay's end reasons (budget, banned).
import { describe, expect, it } from 'vitest';
import { endedCopy } from './state';

describe('ended copy on the free relay', () => {
  it('budget and banned have words; the others keep theirs', () => {
    expect(endedCopy('budget')).toBe('The free relay is full today. Ask the owner to share again tomorrow.');
    expect(endedCopy('banned')).toBe('The relay operator stopped this share.');
    expect(endedCopy('revoked')).toBe('The owner stopped sharing this thread.');
    expect(endedCopy('something-new')).toBeUndefined();
  });
});
