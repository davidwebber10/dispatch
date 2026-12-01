/**
 * Voice: a Pretty thread as a voice target (4.18.0, "Talk to a thread"). ADAPTER ONLY.
 *
 * Talk has one voice engine (session.ts, gate.ts, prompt.ts, the realtime provider, the hub and its
 * lookups). Today its target is Chat (ChatPort). This module is the thread side of the same engine:
 * what a voice session needs of ONE thread, read from the daemon's own services. It holds no voice
 * logic, no gate and no tools: the engine keeps the spoken yes, the lookups, send_to_user and the
 * narration channel (control.say). A later CLI/PTY adapter gives the same shape.
 *
 *   info()      name, project, status, task, harness           the context at the start
 *   activity()  the newest transcript items as short lines     "what are you doing", "did tests pass"
 *   question()  the open AskUserQuestion card, if any          question cards by voice (question.ts)
 *   answer()    answer that card as the owner                  only after the engine's spoken yes
 *   send()      an instruction to the thread as the owner      only after the engine's spoken yes
 *   stop()      stop the thread's turn                         only after the engine's spoken yes
 *
 * Every text that can reach the voice model goes through the scrub (speakable.ts): no code, path,
 * link, hash or id. Thinking and tool inputs never leave here. The lines are data written by a
 * thread (maybe shaped by a page it read): the engine marks them as untrusted.
 */
import type { PendingPermission } from '../structured/manager.js';
import { speakable } from './speakable.js';
import { questionsOf, type VoiceQuestion } from './question.js';

/** One transcript item, as conversation/transcript.ts gives it (the fields this adapter reads). */
export interface TailItem { kind: string; text?: string; toolName?: string; toolTitle?: string; toolDetail?: string; isError?: boolean }

export interface ThreadTargetDeps {
  /** The thread, or null when it is gone. `structured`: a Pretty thread. `mission`: its task, when it has one. */
  terminal(id: string): { id: string; label: string; projectName: string; type: string; structured: boolean; mission?: string } | null;
  /** The committed status (status/service.ts snapshot). */
  status(id: string): { status: string; activity: string | null } | null;
  /** The newest transcript items, oldest first. */
  tail(id: string, limit: number): TailItem[];
  pending(id: string): PendingPermission | null;
  /** SessionService.answerPermission(id, requestId, { decision: 'allow', answers }). */
  answer(id: string, requestId: string, answers: Record<string, string>): boolean;
  /** SessionService.sendThreadMessage(id, text, 'user') and noteUserPrompt, as the message route does. */
  send(id: string, text: string): unknown;
  interrupt(id: string): boolean;
}

export interface ThreadInfo { id: string; label: string; project: string; status: string; activity: string | null; task: string; harness: string; structured: boolean }

export interface ThreadTarget {
  readonly id: string;
  info(): ThreadInfo | null;
  activity(limit?: number): string[];
  question(): { requestId: string; questions: VoiceQuestion[] } | null;
  answer(requestId: string, answers: Record<string, string>): boolean;
  send(text: string): void;
  stop(): boolean;
}

/** A name for the voice: scrubbed, with no closing period (the same rule as `name` in session.ts). */
const nameOf = (s: string): string => speakable(s, 80).replace(/[.:,;]+$/, '');
const LINE_MAX = 240;
const TASK_MAX = 300;
export const ACTIVITY_ITEMS = 40;

/** The counts of a test run in a tool result, or null when the text is not one. Vitest, Jest, pytest and go. */
export function testOutcome(text: string): { passed: number; failed: number } | null {
  if (!text) return null;
  const count = (line: string, word: string): number => Number(new RegExp(`(\\d+) ${word}`).exec(line)?.[1] ?? 0);
  const summary = text.split('\n').reverse().find((l) => /^\s*Tests:?\s+\d/.test(l) || (/^=+ .*\b(passed|failed)\b.*=+\s*$/.test(l.trim())));
  if (summary) return { passed: count(summary, 'passed'), failed: count(summary, 'failed') };
  const lines = text.split('\n');
  const ok = lines.filter((l) => /^ok\s+\S/.test(l)).length;
  const fail = lines.filter((l) => /^FAIL\t/.test(l)).length;
  return ok || fail ? { passed: ok, failed: fail } : null;
}

/** The one line the voice says for a status edge, or null when the edge is not news. */
export function narrate(prev: string | null, next: string): string | null {
  if (prev === next) return null;
  if (next === 'working' && prev !== 'starting') return 'The thread started working.';
  if (next === 'needs_input') return 'The thread waits on you.';
  if (next === 'idle' && prev === 'working') return 'The thread finished its turn.';
  if (next === 'done') return 'The thread is done.';
  if (next === 'error') return 'The thread stopped with an error.';
  return null;
}

function toolLine(name: string | undefined): string {
  if (name === 'Bash') return 'ran a command';
  if (name === 'Edit' || name === 'Write' || name === 'MultiEdit' || name === 'NotebookEdit') return 'changed a file';
  if (name === 'Read' || name === 'Grep' || name === 'Glob') return 'read files';
  if (name === 'AskUserQuestion') return 'asked you a question';
  return 'used a tool';
}

export function createThreadTarget(id: string, d: ThreadTargetDeps): ThreadTarget {
  const lines = (limit: number): string[] => {
    const out: string[] = [];
    for (const it of d.tail(id, limit)) {
      if (it.kind === 'user') { const t = speakable(it.text ?? '', LINE_MAX); if (t) out.push(`owner: ${t}`); }
      else if (it.kind === 'assistant') { const t = speakable(it.text ?? '', LINE_MAX); if (t) out.push(`thread: ${t}`); }
      else if (it.kind === 'tool') out.push(`thread ${toolLine(it.toolName)}`);
      else if (it.kind === 'tool-result') {
        const r = testOutcome(it.text ?? '');
        if (r) out.push(`tests: ${r.passed} passed, ${r.failed} failed`);
        else if (it.isError) out.push('a tool failed');
      }
      // thinking, images and notices never reach the voice
    }
    return out;
  };
  return {
    id,
    info() {
      const t = d.terminal(id);
      if (!t) return null;
      const st = d.status(id);
      let task = speakable(t.mission ?? '', TASK_MAX);
      if (!task) task = speakable(d.tail(id, ACTIVITY_ITEMS).find((x) => x.kind === 'user')?.text ?? '', TASK_MAX);
      return {
        id, label: nameOf(t.label) || 'this thread', project: nameOf(t.projectName), status: st?.status ?? 'idle',
        activity: st?.activity ? speakable(st.activity, 120) : null, task, harness: t.type, structured: t.structured,
      };
    },
    activity: (limit = ACTIVITY_ITEMS) => lines(limit),
    question() {
      const p = d.pending(id);
      const questions = questionsOf(p);
      return p && questions.length ? { requestId: p.requestId, questions } : null;
    },
    answer: (requestId, answers) => d.answer(id, requestId, answers),
    send(text) {
      const t = text.trim();
      if (!t) throw new Error('An instruction for the thread is empty.');
      d.send(id, t);
    },
    stop: () => d.interrupt(id),
  };
}
