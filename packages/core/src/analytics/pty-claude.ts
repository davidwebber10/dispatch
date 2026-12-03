import fs from 'fs';
import { toolNameOf, type Measurement } from '../db/telemetry.js';
import { usageFromFrame, SYNTHETIC_MODEL } from './frames.js';

export interface TailResult {
  input: number; output: number; cacheRead: number; cacheCreate: number;
  measurements: Measurement[];
  incomplete: boolean;
  messages: number; toolCalls: number; model: string; nextOffset: number;
}

/**
 * Sum the usage in a Claude transcript from `fromOffset` to the end. `measurements` also holds
 * one tool fact for each tool call and one compaction fact for each compaction of the context.
 * The reader does not know which file it reads: for a subagent transcript, the caller leaves the
 * compaction measurements out (analytics/pty-capture.ts readSubagents).
 *
 * A Claude transcript carries per-message usage and no running total, so a turn's
 * usage is the sum of the messages written since the previous read — which is why
 * this needs a byte cursor at all. The Codex reader does not, because it diffs a
 * total that means the same thing wherever it is found.
 *
 * A file SHORTER than the offset means something rewrote it (a compaction is the
 * suspected cause; nobody has verified Claude's transcript is strictly append-only
 * across one). Reading from a stale offset would return garbage, so start over.
 */
export function readClaudeTail(file: string, fromOffset: number): TailResult | null {
  let size: number;
  try { size = fs.statSync(file).size; } catch { return null; }

  const start = fromOffset > size ? 0 : fromOffset;

  let raw: string;
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const len = size - start;
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, start);
      raw = buf.toString('utf-8');
    } finally { fs.closeSync(fd); }
  } catch { return null; }

  const out: TailResult = {
    input: 0, output: 0, cacheRead: 0, cacheCreate: 0,
    incomplete: !raw.endsWith('\n') && raw.length > 0, measurements: [], messages: 0, toolCalls: 0, model: '', nextOffset: start,
  };

  let offset = start;
  // Only advance over complete lines; an incomplete final frame makes turn coverage partial.
  const complete = raw.slice(0, raw.lastIndexOf('\n') + 1);
  for (const ln of complete.split('\n').slice(0, -1)) {
    offset += Buffer.byteLength(ln + '\n');
    out.nextOffset = offset;
    if (!ln.trim()) continue;
    let ev: unknown;
    try { ev = JSON.parse(ln); } catch { out.incomplete = true; continue; }
    const native = (ev && typeof ev === 'object' ? ev : {}) as any;
    // One compaction fact per `compact_boundary` line: the harness summarized the context of the
    // thread (`compactMetadata.trigger` is `auto` or `manual`). The fact holds a count only: no
    // tokens, and nothing of the text or the metadata of the line. The event id is `compaction:`
    // and the uuid of the line, the scheme of a Claude Pretty thread (normalize.ts
    // claudeCompaction), so a second read of the line is the same fact. A line with no uuid
    // cannot be known again on a second read, and the capture does read lines again (the late
    // sweep): it is skipped.
    if (native.type === 'system' && native.subtype === 'compact_boundary') {
      if (typeof native.uuid === 'string' && native.uuid) out.measurements.push({ input: 0, output: 0, cacheRead: 0, cacheCreate: 0,
        model: '', eventId: `compaction:${native.uuid}`, source: 'pty', kind: 'compaction', coverage: 'reported' });
      continue;
    }
    const lineId = native.message?.id ?? native.uuid ?? `byte:${offset}`;
    // One tool fact per tool_use block, with the NAME of the tool (never its input, and never a
    // value that is not a name: db/telemetry.ts toolNameOf). The event id
    // is the block id, so the lines of one message (Claude writes one line per content block, each
    // with the message id and its usage) and a second read of a line never count a call twice.
    const content = Array.isArray(native?.message?.content) ? native.message.content : [];
    content.forEach((block: any, index: number) => {
      if (block?.type !== 'tool_use') return;
      out.toolCalls += 1;
      const toolName = toolNameOf(block.name);
      out.measurements.push({ input: 0, output: 0, cacheRead: 0, cacheCreate: 0,
        model: typeof native.message?.model === 'string' && native.message.model !== SYNTHETIC_MODEL ? native.message.model : '',
        eventId: typeof block.id === 'string' && block.id ? block.id : `${lineId}:tool:${index}`,
        source: 'pty', kind: 'tool', toolCalls: 1, coverage: 'reported', ...(toolName ? { toolName } : {}) });
    });
    const usage = usageFromFrame(ev);
    if (!usage) continue;
    // The usage fact holds no tool count: the tool facts above do, and the turn sums its facts.
    out.measurements.push({ ...usage, eventId: lineId, source: 'pty', coverage: native.message?.id || native.uuid ? 'reported' : 'partial' });
    out.input += usage.input;
    out.output += usage.output;
    out.cacheRead += usage.cacheRead;
    out.cacheCreate += usage.cacheCreate;
    out.messages += 1;
    if (usage.model) out.model = usage.model;
  }

  return out;
}
