/**
 * Voice target: a thread, Pretty or CLI (4.18.0, "Talk to a thread"). ONE adapter, two capability
 * sets (plan section 4.3). It holds no voice logic: the engine keeps the policy, the gate, the
 * narration and the scrub. This file only reads the thread and acts on it.
 *
 *  - Pretty: the harness manager gives the events (turn edges, tool calls, cards). Questions and
 *    approvals are answered through the same call as the card's buttons.
 *  - CLI (a PTY): the status service gives the turn edges; the transcript gives the text, read
 *    about 3 s after the turn end (Claude writes the last line late). No cards, no interrupt.
 *
 * Words go with the source 'user' (Codex resets its auto-turn count on it). The "via voice" mark is
 * the suffix line that the engine adds (speak-results.ts VOICE_SUFFIX); the web shows it as a mark.
 */
import type { IStructuredManager, PendingPermission } from '../../structured/manager.js';
import type { CardAnswer, TargetCaps, TargetCard, TargetEvent, TargetItem, VoiceTarget } from '../target.js';
import { buildThreadContext, threadStatusForVoice } from '../context.js';
import { toolClass } from '../narrator.js';
import { testOutcome, VOICE_SUFFIX } from '../speak-results.js';

/** One transcript item, as conversation/transcript.ts gives it (the fields read here). */
export interface TailItem { kind: string; text?: string; toolName?: string; toolDetail?: string; isError?: boolean }

export interface ThreadDeps {
  terminal(id: string): { id: string; label: string; projectName: string; type: string; transport: 'structured' | 'pty'; mission?: string } | null;
  status(id: string): { status: string; activity: string | null } | null;
  tail(id: string, limit: number): TailItem[];
  pending(id: string): PendingPermission | null;
  answerPermission(id: string, requestId: string, d: { decision: 'allow' | 'deny'; answers?: Record<string, string>; message?: string }): boolean;
  /** As the message route: SessionService.sendThreadMessage(id, text, 'user'), noteUserPrompt, and markWorking for a PTY. */
  send(id: string, text: string): { transport: 'structured' | 'pty' };
  interrupt(id: string): boolean;
  /** The harness manager of a Pretty thread, or null (a CLI thread). */
  manager(id: string): IStructuredManager | null;
  onStatus(listener: (id: string, s: { status: string; activity: string | null }) => void): () => void;
  /** config.lastOutcome: the report_status summary. */
  lastOutcome(id: string): { summary: string; at: string } | null;
}

export const ACTIVITY_ITEMS = 40;
/** A CLI thread: the transcript's last line comes up to 3 s after the turn end. */
export const CLI_TEXT_DELAY_MS = 3000;
/** A Pretty thread: report_status's summary is written just after the idle event. */
const PRETTY_SUMMARY_DELAY_MS = 300;

const harnessOf = (type: string): string => (type.startsWith('claude') ? 'claude' : type);

/** What a thread can do by voice, by its harness and transport (plan table 4.3). */
export function capsFor(type: string, transport: 'structured' | 'pty'): TargetCaps {
  const h = harnessOf(type);
  const base = { ask: false, search: false };
  if (transport === 'pty') return { send: 'typed', interrupt: false, questions: 'none', approvals: false, toolEvents: false, ...base };
  if (h === 'claude') return { send: 'turn', interrupt: true, questions: 'full', approvals: true, toolEvents: true, ...base };
  if (h === 'codex') return { send: 'steer', interrupt: true, questions: 'options', approvals: true, toolEvents: true, ...base };
  if (h === 'antigravity') return { send: 'queue', interrupt: false, questions: 'none', approvals: false, toolEvents: false, ...base };
  return { send: 'queue', interrupt: true, questions: 'none', approvals: true, toolEvents: true, ...base };
}

const s = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

/** A pending permission as a neutral card. */
export function cardOf(p: PendingPermission | null | undefined): TargetCard | null {
  if (!p) return null;
  if (p.toolName === 'AskUserQuestion') {
    const raw = Array.isArray(p.questions) && p.questions.length ? p.questions : Array.isArray(p.input?.questions) ? p.input.questions : [];
    const questions = raw.flatMap((q: any) => {
      const options = (Array.isArray(q?.options) ? q.options : [])
        .map((o: any) => ({ label: s(o?.label), description: s(o?.description) }))
        .filter((o: { label: string }) => o.label)
        .map((o: { label: string; description: string }) => (o.description ? o : { label: o.label }));
      const question = s(q?.question);
      return question && options.length ? [{ question, ...(s(q?.header) ? { header: s(q.header) } : {}), multiSelect: q?.multiSelect === true, options }] : [];
    });
    return questions.length ? { kind: 'question', id: p.requestId, questions } : null;
  }
  const input = p.input ?? {};
  const summary = s(input.command) || s(input.file_path) || s(input.url) || s(input.description) || JSON.stringify(input).slice(0, 200);
  return { kind: 'approval', id: p.requestId, tool: p.toolName, summary };
}

/** The owner's message without the voice suffix. */
const stripSuffix = (t: string): string => (t.endsWith(VOICE_SUFFIX) ? t.slice(0, -VOICE_SUFFIX.length) : t.split('\n\n(Sent by voice.')[0]);

/** The text of a tool result block (a string, or text blocks). */
function resultText(c: unknown): string {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((b: any) => (typeof b?.text === 'string' ? b.text : '')).join('\n');
  return '';
}

export function createThreadTarget(id: string, d: ThreadDeps): VoiceTarget {
  const t0 = d.terminal(id);
  const harness = harnessOf(t0?.type ?? '');
  const caps = capsFor(t0?.type ?? '', t0?.transport ?? 'structured');

  const items = (limit: number): TargetItem[] => {
    const out: TargetItem[] = [];
    for (const it of d.tail(id, limit)) {
      if (it.kind === 'user') out.push({ kind: 'owner', text: stripSuffix(it.text ?? '') });
      else if (it.kind === 'assistant') out.push({ kind: 'agent', text: it.text ?? '' });
      else if (it.kind === 'tool') out.push({ kind: 'tool', cls: toolClass(harness, it.toolName, it.toolDetail) });
      else if (it.kind === 'tool-result') out.push({ kind: 'result', text: it.text ?? '', ok: it.isError !== true });
      // thinking, images and notices never reach the voice
    }
    return out;
  };
  const info = () => {
    const t = d.terminal(id);
    if (!t) return null;
    const st = d.status(id);
    let task = t.mission ?? '';
    if (!task) task = stripSuffix(d.tail(id, ACTIVITY_ITEMS).find((x) => x.kind === 'user')?.text ?? '');
    return { label: t.label, project: t.projectName, status: st?.status ?? 'idle', activity: st?.activity ?? null, task, harness };
  };
  const pending = () => (caps.questions === 'none' && !caps.approvals ? null : cardOf(d.pending(id)));

  return {
    kind: 'thread',
    id,
    caps,
    info,
    context: () => buildThreadContext(info(), items(ACTIVITY_ITEMS), pending()),
    status: () => threadStatusForVoice(info(), items(ACTIVITY_ITEMS), pending()),
    activity: (limit = ACTIVITY_ITEMS) => items(limit),
    pending,
    subscribe(listener: (e: TargetEvent) => void) {
      const timers = new Set<NodeJS.Timeout>();
      const later = (ms: number, fn: () => void) => { const t = setTimeout(() => { timers.delete(t); fn(); }, ms); timers.add(t); };
      const offs: (() => void)[] = [];
      let turnAt = Date.now();
      const summary = () => {
        const o = d.lastOutcome(id);
        return o && Date.parse(o.at) >= turnAt && o.summary ? o.summary : undefined;
      };
      const m = d.manager(id);
      if (m) {
        const toolCls = new Map<string, ReturnType<typeof toolClass>>();
        const on = (ev: string, fn: (...a: any[]) => void) => {
          const h = (tid: string, ...rest: any[]) => { if (tid === id) fn(...rest); };
          m.on(ev, h);
          offs.push(() => { m.off(ev, h); });
        };
        on('busy', () => { turnAt = Date.now(); listener({ type: 'turn', edge: 'start' }); });
        on('idle', (detail: { summary?: string } | undefined) => later(PRETTY_SUMMARY_DELAY_MS, () => {
          const text = (m.getTurnTexts?.(id) ?? []).join('\n\n').trim();
          const sum = detail?.summary || summary();
          listener({ type: 'turn', edge: 'end', outcome: 'idle', ...(text ? { text } : {}), ...(sum ? { summary: sum } : {}) });
        }));
        on('needs-help', (detail: { summary?: string } | undefined) => listener({ type: 'turn', edge: 'end', outcome: 'needs_help', ...(detail?.summary ? { summary: detail.summary } : {}) }));
        on('failed', () => listener({ type: 'turn', edge: 'end', outcome: 'failed' }));
        if (caps.questions !== 'none' || caps.approvals) {
          on('permission', (p: PendingPermission) => { const c = cardOf(p); if (c) listener({ type: 'card', card: c }); });
          on('permission-cleared', () => listener({ type: 'card', card: null }));
        }
        if (caps.toolEvents) {
          on('event', (e: any) => {
            const content = Array.isArray(e?.message?.content) ? e.message.content : [];
            if (e?.parent_tool_use_id) return; // a subagent's step: not the thread's own
            for (const b of content) {
              if (e.type === 'assistant' && b?.type === 'tool_use') {
                const cls = toolClass(harness, b.name, s(b.input?.command) || s(b.input?.cmd));
                toolCls.set(String(b.id), cls);
                listener({ type: 'tool', phase: 'start', cls });
              } else if (e.type === 'user' && b?.type === 'tool_result') {
                const cls = toolCls.get(String(b.tool_use_id)) ?? 'other';
                toolCls.delete(String(b.tool_use_id));
                const tests = testOutcome(resultText(b.content));
                listener({ type: 'tool', phase: 'end', cls: tests ? 'test' : cls, ok: b.is_error !== true, ...(tests ? { tests } : {}) });
              }
            }
          });
        }
      } else {
        // A CLI thread: the status gives the edges; the text is read from the transcript a little later.
        let last: string | null = null;
        offs.push(d.onStatus((tid, snap) => {
          if (tid !== id || snap.status === last) return;
          const prev = last;
          last = snap.status;
          if (snap.status === 'working') { turnAt = Date.now(); listener({ type: 'turn', edge: 'start' }); return; }
          if (snap.status === 'needs_input') { listener({ type: 'turn', edge: 'end', outcome: 'needs_help' }); return; }
          if (snap.status === 'error') { listener({ type: 'turn', edge: 'end', outcome: 'failed' }); return; }
          if ((snap.status === 'idle' || snap.status === 'done') && prev === 'working') {
            later(CLI_TEXT_DELAY_MS, () => {
              const tail = d.tail(id, ACTIVITY_ITEMS);
              let start = 0;
              for (let i = tail.length - 1; i >= 0; i--) if (tail[i].kind === 'user') { start = i + 1; break; }
              const text = tail.slice(start).filter((x) => x.kind === 'assistant' && x.text).map((x) => String(x.text)).join('\n\n').trim();
              const sum = summary();
              listener({ type: 'turn', edge: 'end', outcome: 'idle', ...(text ? { text } : {}), ...(sum ? { summary: sum } : {}) });
            });
          }
        }));
      }
      return () => { for (const off of offs) off(); for (const t of timers) clearTimeout(t); timers.clear(); };
    },
    send(text) {
      const r = d.send(id, text);
      return r.transport === 'pty' || caps.send === 'turn' ? 'started' : 'queued';
    },
    answer(cardId: string, a: CardAnswer) {
      const p = d.pending(id);
      if (!p || p.requestId !== cardId) return false;
      if (a.kind === 'question') return d.answerPermission(id, cardId, { decision: 'allow', answers: a.answers });
      return d.answerPermission(id, cardId, a.allow ? { decision: 'allow' } : { decision: 'deny', message: 'The owner denied this by voice.' });
    },
    interrupt: () => (caps.interrupt ? d.interrupt(id) : false),
    record(e) {
      const m = d.manager(id);
      if (!m?.postEvent) return; // a CLI thread has no log of its own for these lines
      if (e.type === 'tool') m.postEvent(id, { type: 'system', subtype: 'voice', who: 'tool', text: e.name, ok: e.ok });
      else m.postEvent(id, { type: 'system', subtype: 'voice', who: e.type, text: e.text });
    },
  };
}
