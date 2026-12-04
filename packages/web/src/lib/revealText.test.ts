import { describe, expect, it } from 'vitest';
import { revealText } from './revealText';

describe('revealText', () => {
  it('keeps plain text, new lines and tabs as they are', () => {
    expect(revealText('a\tb\nc')).toEqual({ parts: [{ kind: 'text', text: 'a\tb\nc' }], hidden: 0, lines: 2 });
  });
  it('marks format, tag, zero-width, bidi, control and line-separator characters', () => {
    const r = revealText('a​‌‍⁠b‪‮⁦⁩؜\u{E0001}\u{E007F}\u0007 ­c');
    expect(r.hidden).toBe(14);
    expect(r.parts.filter((p) => p.kind === 'hidden').map((p) => (p as { code: string }).code))
      .toEqual(['U+200B', 'U+200C', 'U+200D', 'U+2060', 'U+202A', 'U+202E', 'U+2066', 'U+2069', 'U+061C', 'U+E0001', 'U+E007F', 'U+0007', 'U+2028', 'U+00AD']);
  });
  it('marks blank look-alike letters and variation selectors', () => {
    expect(revealText('ㅤᅟ️\u{E0100}⠀').hidden).toBe(5);
  });
  it('reads \\r\\n as one new line', () => {
    expect(revealText('a\r\nb')).toEqual({ parts: [{ kind: 'text', text: 'a\nb' }], hidden: 0, lines: 2 });
  });
  it('folds three or more empty lines into one marker, and counts every line', () => {
    const r = revealText('a\n\n\n\n\nb');
    expect(r.lines).toBe(6);
    expect(r.parts).toEqual([{ kind: 'text', text: 'a\n' }, { kind: 'blank', count: 4 }, { kind: 'text', text: '\nb' }]);
    expect(revealText('a\n\n\nb').parts).toEqual([{ kind: 'text', text: 'a\n\n\nb' }]); // two empty lines stay
  });
});
