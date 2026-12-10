// packages/core/src/structured/agy-manager.ts
//
// The Antigravity "Pretty" transport: an IStructuredManager over the CLI's headless stream
// (`agy --input-format stream-json --output-format stream-json`). The payload mapping is in
// agy-translate.ts; this file owns the processes.
//
// A SESSION is what Dispatch sees (one per thread). A PROCESS is one `agy` child. They are not the
// same thing, because the headless mode has no interrupt message, no model switch message and no
// way to change the permission flag:
//
//   Stop            the process is ended. The next message starts a new one with --conversation.
//   Model change    the same.
//   Approval change the same, at once when idle, else after the running turn.
//
// A new process is started only when there is something to send, and only after the old one ended,
// so two processes never write one conversation.
//
// Approvals: the headless mode cannot ask. An autonomous session runs with
// `--dangerously-skip-permissions`. A supervised, smart or policy-bound session runs without it,
// so the CLI refuses a tool that needs approval; the thread says so. This fails closed: a tool
// policy that this harness cannot enforce never gets the skip flag.

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as readline from 'node:readline';
import { authRequiredFrame } from '../auth/auth-failure.js';
import { SENT_MARK } from '../conversation/task-notification.js';
import { childEnv } from '../platform/inherited-env.js';
import { killWithGrace } from '../platform/kill-grace.js';
import { publishTreeToAgent } from '../privsep/paths.js';
import type { JournalRecorder, ThreadRecorder } from '../journal/recorder.js';
import type { Approvals } from '../os/approvals.js';
import type { ContentBlock, IStructuredManager, MessageSource, PendingPermission, PermissionDecision, StatusDeclaration, StructuredSpawnOpts } from './manager.js';
import { AgyTranslator, type AgyAction } from './agy-translate.js';
import { EventRing } from './shared/event-ring.js';
import { StructuredEmitter } from './shared/events.js';
import { settleTurn, type SettleDeps } from './shared/settle-turn.js';
import { BlockDeltaCoalescer } from './shared/stream-compaction.js';

export const SKIP_PERMISSIONS_FLAG = '--dangerously-skip-permissions';

export const NO_APPROVAL_NOTICE =
  'Antigravity cannot ask you for approval in this view. A tool that needs approval is refused. Allow rules in the Antigravity settings file still apply.';

const STDERR_TAIL = 2000;

interface AgyProcess {
  child: ChildProcessWithoutNullStreams;
  translator: AgyTranslator;
  stderr: string;
  /** The CLI wrote its own error result: its exit adds no second error line. */
  reported: boolean;
  /** Resolves when the child ended. */
  ended: Promise<void>;
}

interface AgySession {
  terminalId: string;
  opts: StructuredSpawnOpts;
  ring: EventRing;
  coalescer: BlockDeltaCoalescer;
  recorder?: ThreadRecorder;
  sessionId?: string;
  model?: string;
  escalate: boolean;
  /** The live process. Null after a Stop or a settings change, until the next message. */
  proc: AgyProcess | null;
  /** The process that is ending: the next one waits for it. */
  ending: Promise<void> | null;
  /** Messages that wait for the running turn to end, or for the old process to end. */
  queue: (string | ContentBlock[])[];
  turnActive: boolean;
  /** An approval change arrived during a turn: end the process after it. */
  restartAfterTurn: boolean;
  declared?: StatusDeclaration;
  lastTurnTexts: string[] | null;
}

const IMAGE_EXTS: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/svg+xml': '.svg',
  'image/bmp': '.bmp',
  'image/tiff': '.tiff',
};

function extForMediaType(mediaType: string): string {
  const mime = mediaType.toLowerCase().split(';')[0].trim();
  return IMAGE_EXTS[mime] ?? '.png';
}

function addDirOf(args: string[]): string | undefined {
  const i = args.indexOf('--add-dir');
  return i >= 0 && typeof args[i + 1] === 'string' && args[i + 1] ? args[i + 1] : undefined;
}

function saveAgyImage(dir: string, source: { media_type: string; data: string }): string | null {
  try {
    const buf = Buffer.from(source.data, 'base64');
    if (buf.length === 0) return null;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, `img-${Date.now()}-${randomUUID().slice(0, 8)}${extForMediaType(source.media_type)}`);
    fs.writeFileSync(file, buf, { mode: 0o600 });
    try { fs.chmodSync(file, 0o600); } catch { /* best effort on FS that lacks chmod */ }
    publishTreeToAgent(dir);
    return file;
  } catch {
    return null;
  }
}

/**
 * Turn content as the one thing `agy --input-format stream-json` takes on stdin: text.
 * Because `agy` stream-json rejects non-text content blocks, base64 images are saved to a file
 * inside the thread's `--add-dir` workspace folder (where `read_file` can inspect images even
 * without `--dangerously-skip-permissions`) and referenced by path.
 */
export function toAgyText(
  content: string | ContentBlock[],
  saveImage?: (source: { media_type: string; data: string }) => string | null,
): string {
  if (typeof content === 'string') return content;
  return content.map((b) => {
    if (b.type === 'text') return b.text;
    if (b.source.type === 'base64' && b.source.data && saveImage) {
      const saved = saveImage(b.source);
      if (saved) return `[Attached image saved at ${saved} — use read_file to inspect it before answering]`;
      return '[an image was attached but could not be saved for Antigravity to read]';
    }
    if (b.source.type === 'url' && b.source.url) return `[Attached image URL: ${b.source.url}]`;
    return '[an image was attached but could not be saved for Antigravity to read]';
  }).join('\n');
}

export class AgyStructuredSessionManager extends StructuredEmitter implements IStructuredManager {
  private sessions = new Map<string, AgySession>();
  private defaultEnv: Record<string, string> = {};
  private readonly settleDeps: SettleDeps = {
    idle: (terminalId, detail) => { this.fire('idle', terminalId, detail); },
    needsHelp: (terminalId, detail) => { this.fire('needs-help', terminalId, detail); },
    withSummary: true,
  };

  /** The message journal's recorder. Set by the daemon; a manager with none writes no journal. */
  journal?: JournalRecorder;

  setDefaultEnv(env: Record<string, string>): void { this.defaultEnv = env; }

  spawn(terminalId: string, opts: StructuredSpawnOpts): number {
    if (this.sessions.has(terminalId)) this.kill(terminalId);
    const session: AgySession = {
      terminalId,
      opts,
      ring: new EventRing(),
      coalescer: new BlockDeltaCoalescer(),
      sessionId: opts.resumeId,
      model: opts.model,
      escalate: opts.escalate ?? false,
      proc: null,
      ending: null,
      queue: [],
      turnActive: false,
      restartAfterTurn: false,
      lastTurnTexts: null,
    };
    if (opts.seedEvents?.length) session.ring.seed(opts.seedEvents);
    // No replaySession: a resumed `agy` process does not send the history again.
    session.recorder = this.journal?.attach(terminalId, session.ring, { wholeFrames: false });
    this.sessions.set(terminalId, session);
    if (session.sessionId) {
      session.recorder?.sessionStarted(session.sessionId);
      this.fire('session', terminalId, session.sessionId);
    }
    if (!this.autonomous(session)) this.pushEvent(session, { type: 'system', subtype: 'dispatch_notice', level: 'warning', message: NO_APPROVAL_NOTICE });
    return this.start(session).child.pid ?? -1;
  }

  private autonomous(session: AgySession): boolean {
    return !session.escalate && session.opts.approvals !== 'smart' && !session.opts.toolPolicy;
  }

  private start(session: AgySession): AgyProcess {
    const args = [
      ...session.opts.args,
      ...(this.autonomous(session) ? [SKIP_PERMISSIONS_FLAG] : []),
      ...(session.model ? ['--model', session.model] : []),
      ...(session.sessionId ? ['--conversation', session.sessionId] : []),
    ];
    const child = spawn(session.opts.command, args, {
      cwd: session.opts.workDir,
      env: childEnv(this.defaultEnv, session.opts.env),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let done: () => void = () => {};
    const proc: AgyProcess = {
      child,
      translator: new AgyTranslator(session.model, !!session.sessionId),
      stderr: '',
      reported: false,
      ended: new Promise<void>((resolve) => { done = resolve; }),
    };
    session.proc = proc;
    child.stdin.on('error', () => {}); // EPIPE when the child closes stdin while alive
    child.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString();
      proc.stderr = (proc.stderr + text).slice(-STDERR_TAIL);
      // Without the skip flag the CLI refuses a tool and says so on stderr only. Shown as it
      // arrives: it can come after the result line of its turn.
      if (this.owns(session, proc) && !this.autonomous(session) && text.trim()) {
        this.pushEvent(session, { type: 'system', subtype: 'dispatch_notice', level: 'warning', message: text.trim().slice(-500) });
      }
    });
    readline.createInterface({ input: child.stdout }).on('line', (line) => this.onLine(session, proc, line));
    child.on('error', (err) => {
      done();
      if (!this.owns(session, proc)) return;
      this.pushEvent(session, { type: 'system', subtype: 'spawn_error', message: String(err) });
      this.fire('failed', session.terminalId);
      this.drop(session, 1);
    });
    // 'close', not 'exit': the last stdout lines and the stderr text are in by then.
    child.on('close', (code) => {
      done();
      if (this.owns(session, proc)) this.onProcessEnd(session, proc, code ?? 1);
    });
    return proc;
  }

  /** True while `proc` is the live process of a live session. A replaced process is ignored. */
  private owns(session: AgySession, proc: AgyProcess): boolean {
    return this.sessions.get(session.terminalId) === session && session.proc === proc;
  }

  private onLine(session: AgySession, proc: AgyProcess, line: string): void {
    if (!this.owns(session, proc) || !line.trim()) return;
    let frame: unknown;
    try { frame = JSON.parse(line); } catch { return; }
    this.apply(session, proc, proc.translator.translate(frame));
  }

  private apply(session: AgySession, proc: AgyProcess, actions: AgyAction[]): void {
    for (const action of actions) {
      if (action.kind === 'event') {
        this.pushEvent(session, action.event);
      } else if (action.kind === 'session') {
        if (action.sessionId === session.sessionId) continue;
        session.sessionId = action.sessionId;
        session.recorder?.sessionStarted(action.sessionId);
        this.fire('session', session.terminalId, action.sessionId);
      } else {
        session.turnActive = false;
        if (action.settle.kind === 'failed') proc.reported = true;
        session.lastTurnTexts = proc.translator.lastTurnTexts();
        proc.stderr = '';
        if (action.settle.kind === 'failed') this.fire('failed', session.terminalId);
        else settleTurn(session, action.settle, this.settleDeps);
        if (session.restartAfterTurn) this.endProcess(session);
        this.flush(session);
      }
    }
  }

  private onProcessEnd(session: AgySession, proc: AgyProcess, code: number): void {
    const failed = code !== 0 || session.turnActive;
    if (failed) {
      this.apply(session, proc, proc.translator.abort());
      const why = proc.stderr.trim() || `agy ended with code ${code}`;
      // A turn gets an error footer; a process that dies on its own at start gets a spawn error.
      // Both are read for a signed-out login (auth/auth-failure.ts). Signed out, agy writes an
      // error result first and then exits 1 (agy 1.5.18): that result is the one error line.
      if (session.turnActive) this.pushEvent(session, { type: 'result', subtype: 'error', is_error: true, result: why });
      else if (!proc.reported) this.pushEvent(session, { type: 'system', subtype: 'spawn_error', message: why });
      this.fire('failed', session.terminalId);
    }
    this.drop(session, code);
  }

  private drop(session: AgySession, code: number): void {
    session.recorder?.close();
    this.sessions.delete(session.terminalId);
    this.fire('exit', session.terminalId, code);
  }

  /** End the live process and keep the session. */
  private endProcess(session: AgySession): void {
    session.restartAfterTurn = false;
    const proc = session.proc;
    if (!proc) return;
    session.proc = null; // from here its output and its exit are ignored
    killWithGrace(proc.child);
    const ending = proc.ended.then(() => {
      if (session.ending === ending) session.ending = null;
      if (this.sessions.get(session.terminalId) === session) this.flush(session);
    });
    session.ending = ending;
  }

  /** Send the next waiting message, if a turn can start now. */
  private flush(session: AgySession): void {
    if (session.turnActive || session.ending || !session.queue.length) return;
    const content = session.queue.shift()!;
    let proc = session.proc;
    if (!proc) {
      proc = this.start(session);
      this.fire('process-restarted', session.terminalId, proc.child.pid ?? -1);
    }
    session.turnActive = true;
    this.fire('busy', session.terminalId);
    const attachDir = this.attachmentDir(session);
    const text = toAgyText(content, (src) => saveAgyImage(attachDir, src));
    proc.child.stdin.write(`${JSON.stringify({ event: 'user', message: { content: text } })}\n`);
  }

  private attachmentDir(session: AgySession): string {
    const addDir = addDirOf(session.opts.args);
    if (addDir) return path.join(addDir, 'attachments');
    const safeId = session.terminalId.replace(/[^A-Za-z0-9_-]/g, '_') || 'thread';
    return path.join(os.tmpdir(), 'dispatch-agy-attachments', safeId);
  }

  private pushEvent(session: AgySession, event: unknown): void {
    session.ring.push(event);
    session.coalescer.observe(session.ring, event);
    this.fire('event', session.terminalId, event);
    const auth = authRequiredFrame(event, 'antigravity', session.opts.accountId);
    if (auth) {
      session.ring.push(auth);
      this.fire('event', session.terminalId, auth);
      this.fire('auth-required', session.terminalId, auth);
    }
  }

  postEvent(terminalId: string, event: Record<string, unknown>): void {
    const session = this.sessions.get(terminalId);
    if (session) this.pushEvent(session, event);
  }

  sendMessage(terminalId: string, content: string | ContentBlock[], source?: MessageSource): void {
    const session = this.sessions.get(terminalId);
    if (!session) return;
    const blocks: ContentBlock[] = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
    // The one user bubble: the CLI's own user_input step carries no text. SENT_MARK: a sent
    // message, never classified as harness context (journal/recorder.ts).
    const ev: Record<string | symbol, unknown> = { type: 'user', message: { role: 'user', content: blocks }, [SENT_MARK]: true };
    if (source) ev.meta = { source };
    this.pushEvent(session, ev);
    session.queue.push(content);
    this.flush(session);
  }

  interrupt(terminalId: string): boolean {
    const session = this.sessions.get(terminalId);
    if (!session?.proc || !session.turnActive) return false;
    const proc = session.proc;
    this.apply(session, proc, proc.translator.abort());
    session.lastTurnTexts = proc.translator.lastTurnTexts();
    session.turnActive = false;
    this.pushEvent(session, { type: 'result', subtype: 'agy_turn', is_error: false });
    this.endProcess(session);
    settleTurn(session, { kind: 'idle', summary: '' }, this.settleDeps);
    return true;
  }

  getModel(terminalId: string): string | undefined { return this.sessions.get(terminalId)?.model; }

  /** The next process runs `model`. A model the CLI refuses shows as an error on the next turn. */
  async setModel(terminalId: string, model: string): Promise<string> {
    const session = this.sessions.get(terminalId);
    if (!session) throw new Error('This thread is not running');
    if (session.turnActive) throw new Error('This thread is busy. Change the model when the turn ends');
    session.model = model;
    this.endProcess(session);
    this.pushEvent(session, { type: 'system', subtype: 'model', model, switched: true });
    return model;
  }

  setEscalate(terminalId: string, escalate: boolean): boolean {
    const session = this.sessions.get(terminalId);
    if (!session) return false;
    this.changePermissions(session, () => { session.escalate = escalate; });
    return true;
  }

  /** Auto, ask or smart on a live thread (os/approvals.ts). Ask and smart both drop the skip flag. */
  async setApprovals(terminalId: string, mode: Approvals): Promise<void> {
    const session = this.sessions.get(terminalId);
    if (!session) throw new Error('This thread is not running');
    this.changePermissions(session, () => {
      session.escalate = mode === 'ask';
      session.opts = { ...session.opts, approvals: mode === 'smart' ? 'smart' : undefined };
    });
  }

  /** The permission flag is fixed for a process: a change of it ends the process (after the turn). */
  private changePermissions(session: AgySession, change: () => void): void {
    const before = this.autonomous(session);
    change();
    if (before === this.autonomous(session)) return;
    if (session.turnActive) session.restartAfterTurn = true;
    else this.endProcess(session);
    if (!this.autonomous(session)) this.pushEvent(session, { type: 'system', subtype: 'dispatch_notice', level: 'warning', message: NO_APPROVAL_NOTICE });
  }

  /** There is no approval request in the headless mode, so there is nothing to answer. */
  answerPermission(_terminalId: string, _requestId: string, _decision: PermissionDecision): boolean { return false; }
  getPending(_terminalId: string): PendingPermission | null { return null; }

  /** The headless mode has no compact command: the context indicator keeps the real fill. */
  compact(_terminalId: string): void {}

  noteDeclaredStatus(terminalId: string, decl: StatusDeclaration): void {
    const session = this.sessions.get(terminalId);
    if (session) session.declared = decl;
  }

  getSessionId(terminalId: string): string | undefined { return this.sessions.get(terminalId)?.sessionId; }
  lastFrameAt(terminalId: string): number | undefined { return this.sessions.get(terminalId)?.ring.lastPushAt; }
  getEvents(terminalId: string): unknown[] { return this.sessions.get(terminalId)?.ring.snapshot() ?? []; }
  getEventsTail(terminalId: string, n: number): unknown[] { return this.sessions.get(terminalId)?.ring.tail(n) ?? []; }
  getTurnTexts(terminalId: string): string[] | null {
    const session = this.sessions.get(terminalId);
    return session ? session.lastTurnTexts ?? [] : null;
  }
  isAlive(terminalId: string): boolean { return this.sessions.has(terminalId); }

  kill(terminalId: string): void {
    const session = this.sessions.get(terminalId);
    if (!session) return;
    this.sessions.delete(terminalId);
    if (session.proc) killWithGrace(session.proc.child);
    session.proc = null;
    session.recorder?.close(); // a block that streams at a stop is written
    this.fire('exit', terminalId, 0);
  }

  killAll(): void { for (const id of [...this.sessions.keys()]) this.kill(id); }
}
