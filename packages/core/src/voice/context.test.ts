import { describe, it, expect } from 'vitest';
import { buildVoiceContext, MEMORY_MAX, type VoiceContextRaw } from './context.js';

const raw = (o: Partial<VoiceContextRaw> = {}): VoiceContextRaw => ({ memory: [], projects: [], working: [], needsYou: [], openItems: [], ...o });

describe('the context a voice session starts with', () => {
  it('names the active projects, the threads and the open items', () => {
    const out = buildVoiceContext(raw({
      projects: [{ name: 'dispatch', working: 2, needsYou: 1, openItems: 3 }, { name: 'quiet', working: 0, needsYou: 0, openItems: 0 }],
      working: ['Fix login', 'Chat voice mode'], needsYou: ['Pick a database'],
      openItems: [{ project: 'dispatch', text: 'Decide the voice model default.' }],
      memory: ['The owner asked for a voice mode.', 'Chat started a thread for the voice mode.'],
    }));
    expect(out).toContain('- dispatch: 2 threads work, 1 wait for the owner, 3 open items');
    expect(out).not.toContain('quiet');
    expect(out).toContain('Threads that work now: Fix login; Chat voice mode');
    expect(out).toContain('Threads that wait for the owner: Pick a database');
    expect(out).toContain('- dispatch: Decide the voice model default.');
    expect(out.indexOf('The owner asked for a voice mode.')).toBeLessThan(out.indexOf('Chat started a thread'));
  });

  it('holds no code, link, path, hash or id: the voice cannot read one aloud', () => {
    const out = buildVoiceContext(raw({
      memory: [
        'Chat fixed packages/core/src/voice/session.ts in commit 4bf40f21b59a3ac78f2f, see https://github.com/acme/app/pull/42.',
        'The thread 448b8f6e-0fb9-4397-b929-5bd25db3faac ran `pnpm --filter web test` and it passed.',
      ],
      working: ['Thread endless-turn-3-1795847350444'],
      openItems: [{ project: 'dispatch', text: 'Check /Users/david/Sites/app/.env before the release.' }],
    }));
    expect(out).not.toMatch(/https?:|github\.com|session\.ts|4bf40f21|448b8f6e|pnpm|\.env|\/Users|1795847350444/);
    expect(out).toContain('Chat fixed');
    expect(out).toContain('it passed');
  });

  it('keeps the newest memory lines when the memory is larger than the limit', () => {
    const memory = Array.from({ length: 400 }, (_, k) => `Summary line ${k}: Chat did some work on the project and it went well.`);
    const out = buildVoiceContext(raw({ memory }));
    expect(out.length).toBeLessThan(MEMORY_MAX + 400);
    expect(out).toContain('Summary line 399:');
    expect(out).not.toContain('Summary line 0:');
  });

  it('says so when there is nothing', () => {
    const out = buildVoiceContext(raw());
    expect(out).toContain('Projects with activity:\n- none');
    expect(out).toContain('- nothing yet');
  });
});
