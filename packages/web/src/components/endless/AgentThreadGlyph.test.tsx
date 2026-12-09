import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { AgentThreadGlyph } from './AgentThreadGlyph';

// A chat (Pretty) thread is a bubble, whatever its harness; a CLI thread is a terminal window.
// It was "only a Claude chat thread is a bubble", so a Codex, Grok, OpenCode or Antigravity chat drew a terminal.

const glyph = (harness: string, structured?: boolean) =>
  render(<AgentThreadGlyph harness={harness} structured={structured} mobile={false} />).container.querySelector('[data-glyph]')?.getAttribute('data-glyph');

describe('AgentThreadGlyph', () => {
  it.each(['claude-code', 'codex', 'grok', 'opencode', 'antigravity'])('a %s chat thread is a bubble', (h) => {
    expect(glyph(h, true)).toBe('bubble');
  });
  it.each(['claude-code', 'codex'])('a %s CLI thread is a terminal', (h) => {
    expect(glyph(h, false)).toBe('terminal');
  });
  it('an older daemon sends no `structured`: the harness default mode decides', () => {
    expect(glyph('claude-code')).toBe('bubble');
    expect(glyph('codex')).toBe('terminal');
    expect(glyph('grok')).toBe('bubble');
  });
});
