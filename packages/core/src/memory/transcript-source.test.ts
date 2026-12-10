import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { readFileIncrement, subagentFiles } from './transcript-source.js';

/**
 * Security review 2026-12-10, finding 2: the subagent files beside a thread's transcript are read with the
 * same care as the transcript. A link is never followed (the session folder, the subagents folder, an agent
 * file, a meta file), and a FIFO never blocks the reader.
 */
describe('subagent files', () => {
  let root: string;
  let file: string;
  let sub: string;
  const line = JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' } }) + '\n';

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-sub-'));
    file = path.join(root, 'sess.jsonl');
    fs.writeFileSync(file, line);
    sub = path.join(root, 'sess', 'subagents');
    fs.mkdirSync(sub, { recursive: true });
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('lists a plain agent file with its meta', async () => {
    fs.writeFileSync(path.join(sub, 'agent-a1.jsonl'), line);
    fs.writeFileSync(path.join(sub, 'agent-a1.meta.json'), JSON.stringify({ toolUseId: 'toolu_1', description: 'Look' }));
    expect(await subagentFiles(file)).toEqual([{ agent: 'a1', file: path.join(sub, 'agent-a1.jsonl'), label: 'Subagent: Look', parentCall: 'toolu_1' }]);
  });

  it('leaves out an agent file that is a link, and one whose session folder is a link', async () => {
    const outside = path.join(root, 'outside.jsonl');
    fs.writeFileSync(outside, line);
    fs.symlinkSync(outside, path.join(sub, 'agent-a2.jsonl'));
    expect(await subagentFiles(file)).toEqual([]);

    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-sub-other-'));
    try {
      fs.mkdirSync(path.join(other, 'subagents'));
      fs.writeFileSync(path.join(other, 'subagents', 'agent-a3.jsonl'), line);
      const file2 = path.join(root, 'linked.jsonl');
      fs.writeFileSync(file2, line);
      fs.symlinkSync(other, path.join(root, 'linked'));
      expect(await subagentFiles(file2)).toEqual([]);
    } finally { fs.rmSync(other, { recursive: true, force: true }); }
  });

  it('reads no meta through a link (the agent still goes in, with no link to its call)', async () => {
    fs.writeFileSync(path.join(sub, 'agent-a4.jsonl'), line);
    const secret = path.join(root, 'secret.json');
    fs.writeFileSync(secret, JSON.stringify({ description: 'SECRET', toolUseId: 'toolu_x' }));
    fs.symlinkSync(secret, path.join(sub, 'agent-a4.meta.json'));
    expect(await subagentFiles(file)).toEqual([{ agent: 'a4', file: path.join(sub, 'agent-a4.jsonl'), label: 'Subagent: Subagent', parentCall: null }]);
  });

  it('a FIFO named as an agent file is left out, and reading one does not block', async () => {
    const fifo = path.join(sub, 'agent-a5.jsonl');
    execFileSync('mkfifo', [fifo]);
    expect(await subagentFiles(file)).toEqual([]);
    const started = Date.now();
    expect(await readFileIncrement({ file: fifo, parseLine: () => [] }, null, 0)).toBeNull();
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
