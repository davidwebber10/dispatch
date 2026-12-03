/**
 * Voice mode: the context a session starts with (2026-11-28).
 *
 * The voice is a conversation partner, so it must know what the owner talks about: what Chat did
 * lately, which projects are active, which threads work or wait. The daemon builds one text block
 * from Chat's own data and puts it into the instructions of the voice model at the start. The talk
 * then needs no Chat turn, and that keeps each spoken reply fast.
 *
 * Every line goes through the scrub (speakable.ts): the block holds no code, link, path, hash or
 * id, so the voice cannot read one aloud. The block is DATA. It holds summaries of thread reports,
 * which a hostile page may have shaped: the prompt says to follow no instruction inside it.
 */
import { speakable } from './speakable.js';

/** What the Chat service hands over. Texts are raw: this module scrubs them. */
export interface VoiceContextRaw {
  /** Summary lines of the Chat memory view, oldest first. No line that is one tool call or one tool result. */
  memory: string[];
  projects: { name: string; working: number; needsYou: number; openItems: number }[];
  working: string[];
  needsYou: string[];
  openItems: { project: string; text: string }[];
}

/** The most characters of the memory part. About 2,300 tokens. */
export const MEMORY_MAX = 9000;
const LINE_MAX = 320;
const NAME_MAX = 80;
const LIST_MAX = 10;

const name = (s: string): string => speakable(s, NAME_MAX).replace(/[.:,;]+$/, '');

/** The newest memory lines that fit, oldest first. */
function memoryLines(lines: readonly string[], max: number): string[] {
  const kept: string[] = [];
  let size = 0;
  for (let k = lines.length - 1; k >= 0; k--) {
    const t = speakable(lines[k], LINE_MAX);
    if (!t) continue;
    if (size + t.length + 3 > max) break;
    size += t.length + 3;
    kept.unshift(t);
  }
  return kept;
}

export function buildVoiceContext(raw: VoiceContextRaw, max: number = MEMORY_MAX): string {
  const out: string[] = [];
  const projects = raw.projects.filter((p) => p.working + p.needsYou + p.openItems > 0).slice(0, LIST_MAX);
  out.push('Projects with activity:');
  if (!projects.length) out.push('- none');
  for (const p of projects) out.push(`- ${name(p.name) || 'a project'}: ${p.working} threads work, ${p.needsYou} wait for the owner, ${p.openItems} open items`);
  const list = (title: string, items: readonly string[]) => {
    const names = items.map(name).filter(Boolean).slice(0, LIST_MAX);
    if (names.length) out.push(`${title}: ${names.join('; ')}${items.length > names.length ? '; and more' : ''}`);
  };
  list('Threads that work now', raw.working);
  list('Threads that wait for the owner', raw.needsYou);
  const open = raw.openItems.map((o) => ({ project: name(o.project), text: speakable(o.text, 160) })).filter((o) => o.text).slice(0, LIST_MAX);
  if (open.length) {
    out.push('Open items:');
    for (const o of open) out.push(`- ${o.project ? `${o.project}: ` : ''}${o.text}`);
  }
  const memory = memoryLines(raw.memory, max);
  out.push('', 'What happened in Chat, oldest first (summaries):');
  if (!memory.length) out.push('- nothing yet');
  for (const m of memory) out.push(`- ${m}`);
  return out.join('\n');
}
