// Drives AgyStructuredSessionManager against the fake CLI (tests/fixtures/fake-agy.cjs): no real
// binary, network or sign-in.
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgyStructuredSessionManager, NO_APPROVAL_NOTICE, SKIP_PERMISSIONS_FLAG, toAgyText } from './agy-manager.js';
import type { StructuredSpawnOpts } from './manager.js';

const FAKE = fileURLToPath(new URL('../../tests/fixtures/fake-agy.cjs', import.meta.url));
const managers: AgyStructuredSessionManager[] = [];
afterEach(() => { for (const m of managers.splice(0)) m.killAll(); });

function setup(opts: Partial<StructuredSpawnOpts> = {}, env: Record<string, string> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-'));
  const log = path.join(dir, 'starts.jsonl');
  const m = new AgyStructuredSessionManager();
  managers.push(m);
  const events: any[] = [];
  const seen: [string, unknown][] = [];
  m.on('event', (_id, e) => events.push(e));
  for (const name of ['session', 'busy', 'idle', 'needs-help', 'failed', 'exit', 'process-restarted', 'auth-required'] as const) {
    m.on(name, (...args: unknown[]) => seen.push([name, args[1]]));
  }
  const pid = m.spawn('t1', {
    command: process.execPath,
    args: [FAKE, '--input-format', 'stream-json', '--output-format', 'stream-json'],
    workDir: dir,
    env: { FAKE_AGY_LOG: log, ...env },
    ...opts,
  });
  const starts = (): string[][] => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l).argv) : []);
  const count = (name: string) => seen.filter(([n]) => n === name).length;
  const until = async (check: () => boolean) => {
    const end = Date.now() + 8000;
    while (!check()) {
      if (Date.now() > end) throw new Error(`timed out: ${JSON.stringify(seen)}`);
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  const text = () => events.filter((e) => e.event?.type === 'content_block_delta').map((e) => e.event.delta.text).join('');
  return { m, pid, events, seen, starts, count, until, text };
}

describe('AgyStructuredSessionManager', () => {
  it('runs a turn: echo, tool, text, result, idle, session id', async () => {
    const t = setup();
    expect(t.pid).toBeGreaterThan(0);
    t.m.sendMessage('t1', 'what changed?');
    await t.until(() => t.count('idle') === 1);
    expect(t.m.getSessionId('t1')).toBe('conv-fake-1');
    expect(t.events[0]).toMatchObject({ type: 'user' });
    expect(t.text()).toBe('One file has changes: README.md.');
    expect(t.events.some((e) => e.message?.content?.[0]?.type === 'tool_use')).toBe(true);
    expect(t.events.some((e) => e.type === 'result' && e.is_error === false)).toBe(true);
    expect(t.m.getTurnTexts('t1')).toEqual(['One file has changes: README.md.']);
    expect(t.starts()[0]).toContain(SKIP_PERMISSIONS_FLAG);
  });

  it('keeps one process for two turns, and queues a message sent mid turn', async () => {
    const t = setup();
    t.m.sendMessage('t1', 'one');
    t.m.sendMessage('t1', 'two');
    await t.until(() => t.count('idle') === 2);
    expect(t.starts()).toHaveLength(1);
    expect(t.count('busy')).toBe(2);
  });

  it('passes the model and the conversation id on resume', async () => {
    const t = setup({ model: 'gemini-4-neon-high', resumeId: 'conv-old' });
    t.m.sendMessage('t1', 'again');
    await t.until(() => t.count('idle') === 1);
    expect(t.starts()[0].join(' ')).toContain('--model gemini-4-neon-high --conversation conv-old');
    expect(t.seen[0]).toEqual(['session', 'conv-old']);
  });

  it('reads a closing question as needs-help', async () => {
    const t = setup();
    t.m.sendMessage('t1', 'ask me');
    await t.until(() => t.count('needs-help') === 1);
  });

  it('fails the turn on an ERROR result and stays alive', async () => {
    const t = setup();
    t.m.sendMessage('t1', 'fail please');
    await t.until(() => t.count('failed') === 1);
    expect(t.m.isAlive('t1')).toBe(true);
  });

  it('reports a process that dies mid turn', async () => {
    const t = setup();
    t.m.sendMessage('t1', 'die now');
    await t.until(() => t.count('exit') === 1);
    expect(t.count('failed')).toBe(1);
    expect(t.events.find((e) => e.type === 'result')).toMatchObject({ is_error: true, result: expect.stringContaining('lost the connection') });
    expect(t.m.isAlive('t1')).toBe(false);
  });

  it('reports a signed-out CLI as auth required', async () => {
    const t = setup({}, { FAKE_AGY_AUTH: '0' });
    await t.until(() => t.count('exit') === 1);
    expect(t.count('auth-required')).toBe(1);
    // One error line, not the result and then a second one for the exit.
    expect(t.events.filter((e) => e.type === 'result' || e.subtype === 'spawn_error')).toHaveLength(1);
  });

  it('the sign-in frame names the account of the thread', async () => {
    const t = setup({ accountId: 'g2' }, { FAKE_AGY_AUTH: '0' });
    await t.until(() => t.count('auth-required') === 1);
    expect(t.seen.find(([n]) => n === 'auth-required')?.[1]).toMatchObject({ subtype: 'auth_required', provider: 'antigravity', accountId: 'g2' });
  });

  it('Stop ends the process, settles idle, and the next message resumes the conversation', async () => {
    const t = setup();
    t.m.sendMessage('t1', 'hang');
    await t.until(() => t.text() === 'Working on it');
    expect(t.m.interrupt('t1')).toBe(true);
    expect(t.count('idle')).toBe(1);
    expect(t.m.isAlive('t1')).toBe(true);
    t.m.sendMessage('t1', 'go on');
    await t.until(() => t.count('idle') === 2);
    expect(t.count('exit')).toBe(0);
    expect(t.count('process-restarted')).toBe(1);
    expect(t.starts()[1].join(' ')).toContain('--conversation conv-fake-1');
  });

  it('applies a model switch at the next process', async () => {
    const t = setup();
    t.m.sendMessage('t1', 'one');
    await t.until(() => t.count('idle') === 1);
    await expect(t.m.setModel('t1', 'gemini-3.1-pro-high')).resolves.toBe('gemini-3.1-pro-high');
    t.m.sendMessage('t1', 'two');
    await t.until(() => t.count('idle') === 2);
    expect(t.starts()[1].join(' ')).toContain('--model gemini-3.1-pro-high --conversation conv-fake-1');
  });

  it.each([
    ['supervised', { escalate: true }],
    ['smart approvals', { approvals: 'smart' as const }],
    ['a tool policy', { toolPolicy: () => ({ allow: true as const }) }],
  ])('never skips permissions for %s, and says so', async (_name, opts) => {
    const t = setup(opts);
    t.m.sendMessage('t1', 'denied');
    await t.until(() => t.count('idle') === 1 && t.events.filter((e) => e.subtype === 'dispatch_notice').length === 2);
    expect(t.starts()[0]).not.toContain(SKIP_PERMISSIONS_FLAG);
    const notices = t.events.filter((e) => e.subtype === 'dispatch_notice').map((e) => e.message);
    expect(notices[0]).toBe(NO_APPROVAL_NOTICE);
    expect(notices[1]).toContain('needs permission');
  });

  it('changes the permission flag live', async () => {
    const t = setup({ escalate: true });
    t.m.setEscalate('t1', false);
    t.m.sendMessage('t1', 'go');
    await t.until(() => t.count('idle') === 1);
    expect(t.starts().at(-1)).toContain(SKIP_PERMISSIONS_FLAG);
  });

  it('applies Ask, Smart and Auto from the approvals switch to the next process', async () => {
    const t = setup();
    for (const [mode, skips] of [['ask', false], ['smart', false], ['auto', true]] as const) {
      await t.m.setApprovals('t1', mode);
      const turns = t.count('idle');
      t.m.sendMessage('t1', 'go');
      await t.until(() => t.count('idle') === turns + 1);
      expect(t.starts().at(-1)!.includes(SKIP_PERMISSIONS_FLAG), mode).toBe(skips);
    }
  });

  it('kill ends the session once', () => {
    const t = setup();
    t.m.kill('t1');
    expect(t.count('exit')).toBe(1);
    expect(t.m.isAlive('t1')).toBe(false);
  });

  it('saves attached base64 images inside --add-dir/attachments and sends read_file paths to agy while keeping image blocks in the UI echo', async () => {
    const addDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-adddir-'));
    const inputsLog = path.join(addDir, 'inputs.jsonl');
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const b64 = pngBytes.toString('base64');
    try {
      const t = setup(
        { args: [FAKE, '--input-format', 'stream-json', '--output-format', 'stream-json', '--add-dir', addDir] },
        { FAKE_AGY_INPUTS: inputsLog },
      );
      t.m.sendMessage('t1', [
        { type: 'text', text: 'What is in this screenshot?' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: b64 } },
      ]);
      await t.until(() => t.count('idle') === 1);

      // The UI user bubble still carries the original base64 image block for inline rendering.
      expect(t.events[0]).toMatchObject({
        type: 'user',
        message: {
          role: 'user',
          content: [
            { type: 'text', text: 'What is in this screenshot?' },
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: b64 } },
          ],
        },
      });

      // The stdin line sent to agy points to the saved file inside --add-dir/attachments.
      const sent = JSON.parse(fs.readFileSync(inputsLog, 'utf8').trim()) as string;
      expect(sent).toContain('What is in this screenshot?');
      const match = /\[Attached image saved at (.+?\.png) — use read_file to inspect it before answering\]/.exec(sent);
      expect(match).not.toBeNull();
      const savedPath = match![1];
      expect(savedPath.startsWith(path.join(addDir, 'attachments') + path.sep)).toBe(true);
      expect(fs.readFileSync(savedPath)).toEqual(pngBytes);
    } finally {
      fs.rmSync(addDir, { recursive: true, force: true });
    }
  });

  it('toAgyText handles image-only messages, URL images, and save failures cleanly', () => {
    expect(toAgyText(
      [{ type: 'image', source: { type: 'base64', media_type: 'image/webp', data: 'QUJD' } }],
      () => '/tmp/img-1.webp',
    )).toBe('[Attached image saved at /tmp/img-1.webp — use read_file to inspect it before answering]');
    expect(toAgyText(
      [{ type: 'image', source: { type: 'url', url: 'https://example.com/a.png' } }],
    )).toBe('[Attached image URL: https://example.com/a.png]');
    expect(toAgyText(
      [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } }],
      () => null,
    )).toBe('[an image was attached but could not be saved for Antigravity to read]');
  });
});
