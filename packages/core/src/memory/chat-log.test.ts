import { describe, it, expect } from 'vitest';
import { redactSnippet } from './chat-log.js';

describe('Chat scope snippets (security review 2026-12-10)', () => {
  it('mask every piece of a Dispatch key, also when the snippet starts after the key\'s prefix', () => {
    const body = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcdefg'; // 43 characters, no _ or -
    const text = `the key was dck_${body} for the turn`;
    expect(redactSnippet(`…${body} for the turn`, text)).toBe('…[redacted] for the turn');
    expect(redactSnippet(`the key was dck_${body} for`, text)).toBe('the key was dck_[redacted] for');
    const split = 'AbCdEfGhIjKlMnOp_QrStUvWxYz0123-456789abcde';
    expect(redactSnippet('…QrStUvWxYz0123-456789abcde for', `x dck_${split} y`)).toBe('…[redacted]-[redacted] for');
    expect(redactSnippet('plain words', 'plain words')).toBe('plain words');
  });
});
