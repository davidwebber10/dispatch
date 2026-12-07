// Moving a thread to another project (SessionService.moveTab, POST /api/terminals/:id/move): a thread
// in its project's folder takes the new project's folder, its Claude Code transcript goes with it so
// `--resume` finds it there, files stay where they were written, and a busy thread is refused.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';
import { initSchema } from '../../src/db/schema.js';
import * as sessionsDb from '../../src/db/sessions.js';
import * as terminalsDb from '../../src/db/terminals.js';
import { SessionService } from '../../src/sessions/service.js';
import { encodeClaudeProjectDir } from '../../src/platform/encode.js';
import { carryClaudeTranscript } from '../../src/sessions/move-transcript.js';
import { clearTranscriptPathCache } from '../../src/sessions/transcript-path.js';

class FakePty extends EventEmitter {
  alive = new Set<string>();
  spawns: { id: string; command: string; args: string[]; cwd: string }[] = [];
  isAlive(id: string) { return this.alive.has(id); }
  kill(id: string) { this.alive.delete(id); this.emit('exit', id, 0); }
  spawn(id: string, command: string, args: string[], cwd: string) { this.alive.add(id); this.spawns.push({ id, command, args, cwd }); return 4321; }
  write() {}
  setDefaultEnv() {}
}

const SID = '0f6c1c3e-6d0a-4a39-9d7e-3c1f0b8a2b11';

let home: string;
let realHome: string | undefined;
let db: Database.Database;
let pty: FakePty;
let svc: SessionService;
let dirA: string;
let dirB: string;
const projects = () => path.join(home, '.claude', 'projects');
const transcriptAt = (dir: string, id = SID) => path.join(projects(), encodeClaudeProjectDir(dir, 'darwin'), `${id}.jsonl`);
const write = (file: string, text: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const refusal = async (p: Promise<unknown>) => { try { await p; return null; } catch (e) { return { status: (e as { status?: number }).status, message: (e as Error).message }; } };
const row = (id: string) => terminalsDb.getById(db, id)!;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-move-'));
  realHome = process.env.HOME;
  process.env.HOME = home;
  clearTranscriptPathCache();
  dirA = path.join(home, 'projects', 'alpha');
  dirB = path.join(home, 'projects', 'beta');
  fs.mkdirSync(dirA, { recursive: true });
  fs.mkdirSync(dirB, { recursive: true });
  db = new Database(':memory:');
  initSchema(db);
  sessionsDb.create(db, { id: 'A', provider: 'claude-code', name: 'alpha', workingDir: dirA });
  sessionsDb.create(db, { id: 'B', provider: 'claude-code', name: 'beta', workingDir: dirB });
  pty = new FakePty();
  svc = new SessionService(db, pty as any, path.join(home, 'mcp.json'));
});

afterEach(() => {
  process.env.HOME = realHome;
  clearTranscriptPathCache();
  fs.rmSync(home, { recursive: true, force: true });
});

describe('moveTab: the thread follows the project folder', () => {
  it('moves a Claude Code thread: new project, new folder, transcript copied, files and old transcript kept', async () => {
    terminalsDb.create(db, { id: 't', sessionId: 'A', type: 'claude-code', label: 't', workingDir: dirA, externalId: SID });
    write(transcriptAt(dirA), '{"type":"user","message":"remember 42"}\n');
    write(path.join(path.dirname(transcriptAt(dirA)), SID, 'subagents', 'x.jsonl'), 'sub\n');
    write(path.join(dirA, 'report.csv'), 'a,b\n');

    const moved = await svc.moveTab('t', 'B');

    expect(moved?.sessionId).toBe('B');
    expect(row('t').working_dir).toBe(dirB);
    expect(fs.readFileSync(transcriptAt(dirB), 'utf8')).toContain('remember 42');
    expect(fs.existsSync(path.join(path.dirname(transcriptAt(dirB)), SID, 'subagents', 'x.jsonl'))).toBe(true);
    expect(fs.existsSync(transcriptAt(dirA))).toBe(true); // the source is kept
    expect(fs.existsSync(path.join(dirA, 'report.csv'))).toBe(true); // files do not move
    expect(fs.existsSync(path.join(dirB, 'report.csv'))).toBe(false);
  });

  it('a running thread is stopped and resumed in the new folder, where its transcript now is', async () => {
    terminalsDb.create(db, { id: 't', sessionId: 'A', type: 'claude-code', label: 't', workingDir: dirA, externalId: SID });
    write(transcriptAt(dirA), '{"type":"user"}\n');
    pty.alive.add('t');

    await svc.moveTab('t', 'B');

    expect(pty.isAlive('t')).toBe(true);
    const spawn = pty.spawns.at(-1)!;
    expect(spawn.cwd).toBe(dirB);
    expect(spawn.args).toContain(SID); // a resume, not a new conversation
    expect(fs.existsSync(transcriptAt(spawn.cwd))).toBe(true); // what `claude --resume` looks for
  });

  it('a stopped thread is not started; its next start runs in the new folder', async () => {
    terminalsDb.create(db, { id: 't', sessionId: 'A', type: 'claude-code', label: 't', workingDir: dirA, externalId: SID });
    write(transcriptAt(dirA), '{}\n');
    await svc.moveTab('t', 'B');
    expect(pty.spawns).toEqual([]);
    svc.relaunchTerminal('t');
    expect(pty.spawns.at(-1)!.cwd).toBe(dirB);
  });

  it('a thread with no conversation yet moves without a copy', async () => {
    terminalsDb.create(db, { id: 't', sessionId: 'A', type: 'claude-code', label: 't', workingDir: dirA });
    await svc.moveTab('t', 'B');
    expect(row('t').working_dir).toBe(dirB);
    expect(fs.existsSync(projects())).toBe(false);
  });

  it('a Codex thread takes the new folder (it resumes by id)', async () => {
    terminalsDb.create(db, { id: 'c', sessionId: 'A', type: 'codex', label: 'c', workingDir: dirA, externalId: 'codex-thread-1' });
    await svc.moveTab('c', 'B');
    expect(row('c').working_dir).toBe(dirB);
    expect(row('c').session_id).toBe('B');
  });

  it('moving back replaces the older copy with the one the thread wrote last', async () => {
    terminalsDb.create(db, { id: 't', sessionId: 'A', type: 'claude-code', label: 't', workingDir: dirA, externalId: SID });
    write(transcriptAt(dirA), 'turn 1\n');
    await svc.moveTab('t', 'B');
    fs.appendFileSync(transcriptAt(dirB), 'turn 2\n');
    await svc.moveTab('t', 'A');
    expect(fs.readFileSync(transcriptAt(dirA), 'utf8')).toBe('turn 1\nturn 2\n');
    expect(row('t').working_dir).toBe(dirA);
  });
});

describe('moveTab: what does not follow, and refusals', () => {
  it('a thread in its own folder (a worktree) keeps it; only the project changes', async () => {
    const wt = path.join(dirA, '.claude', 'worktrees', 'fix');
    terminalsDb.create(db, { id: 'w', sessionId: 'A', type: 'claude-code', label: 'w', workingDir: wt, externalId: SID });
    await svc.moveTab('w', 'B');
    expect(row('w').session_id).toBe('B');
    expect(row('w').working_dir).toBe(wt);
    expect(fs.existsSync(transcriptAt(dirB))).toBe(false);
  });

  it('a shell tab keeps its folder and is not stopped', async () => {
    terminalsDb.create(db, { id: 'sh', sessionId: 'A', type: 'shell', label: 'sh', workingDir: dirA });
    pty.alive.add('sh');
    await svc.moveTab('sh', 'B');
    expect(row('sh').session_id).toBe('B');
    expect(row('sh').working_dir).toBe(dirA);
    expect(pty.isAlive('sh')).toBe(true);
    expect(pty.spawns).toEqual([]);
  });

  it('refuses with 409 while the thread works or waits for an answer; nothing changes', async () => {
    terminalsDb.create(db, { id: 't', sessionId: 'A', type: 'claude-code', label: 't', workingDir: dirA, externalId: SID });
    for (const status of ['working', 'needs_input']) {
      terminalsDb.updateStatus(db, 't', status);
      expect((await refusal(svc.moveTab('t', 'B')))?.status).toBe(409);
      expect(row('t').session_id).toBe('A');
      expect(row('t').working_dir).toBe(dirA);
    }
  });

  it('404 for a missing project; null for a missing thread; a move to its own project changes nothing', async () => {
    terminalsDb.create(db, { id: 't', sessionId: 'A', type: 'claude-code', label: 't', workingDir: dirA });
    expect(await refusal(svc.moveTab('t', 'nope'))).toEqual({ status: 404, message: 'Project not found' });
    expect(await svc.moveTab('missing', 'B')).toBeNull();
    expect((await svc.moveTab('t', 'A'))?.sessionId).toBe('A');
    expect(row('t').working_dir).toBe(dirA);
  });

  it('a failed copy keeps the thread in its project and folder, and starts it again there', async () => {
    terminalsDb.create(db, { id: 't', sessionId: 'A', type: 'claude-code', label: 't', workingDir: dirA, externalId: SID });
    write(transcriptAt(dirA), '{}\n');
    // The destination key is a FILE, so the folder for the copy cannot be made.
    write(path.dirname(transcriptAt(dirB)), 'in the way');
    pty.alive.add('t');
    expect((await refusal(svc.moveTab('t', 'B')))?.status).toBe(500);
    expect(row('t').session_id).toBe('A');
    expect(row('t').working_dir).toBe(dirA);
    expect(pty.spawns.at(-1)!.cwd).toBe(dirA);
  });
});

describe('carryClaudeTranscript', () => {
  it('refuses a session id that is not a plain id, and does not follow a link as the source', () => {
    expect(() => carryClaudeTranscript(dirA, dirB, '../../etc', projects(), null)).toThrow('bad session id');
    const outside = path.join(home, 'secret.txt');
    fs.writeFileSync(outside, 'secret');
    fs.mkdirSync(path.dirname(transcriptAt(dirA)), { recursive: true });
    fs.symlinkSync(outside, transcriptAt(dirA));
    // resolveTranscriptPath only accepts a plain file, so a link is "no transcript": nothing is copied.
    expect(carryClaudeTranscript(dirA, dirB, SID, projects(), null).from).toBeNull();
    expect(fs.existsSync(transcriptAt(dirB))).toBe(false);
  });
});
