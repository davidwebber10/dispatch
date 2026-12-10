// packages/core/src/sessions/move-transcript.ts
// Carry a Claude Code conversation to a new working folder, for a thread that moves to another project.
//
// Claude Code keeps a conversation under `~/.claude/projects/<encoded cwd>/<session>.jsonl` (with an
// optional `<session>/` folder beside it: subagent transcripts, large tool results). `claude --resume
// <session>` looks ONLY under the folder of its current directory: a thread whose folder changes
// without its transcript starts with no history ("No conversation found"). So the move copies the
// transcript, and its folder, to the new folder's key before the thread runs there.
//
// The source is kept: nothing is deleted. The copy replaces an older copy at the destination (a thread
// moved A -> B -> A: the copy in A is older than the one in B, which is the one the thread wrote last).
// On a box with privilege separation the transcript store belongs to the agent, so the copy runs as the
// agent (privsep/agent-fs.ts agentNode): a link the agent planted there leads only where it could go.
import fs from 'node:fs';
import path from 'node:path';
import { encodeClaudeProjectDir } from '../platform/encode.js';
import { agentNode } from '../privsep/agent-fs.js';
import { privsep, type PrivsepConfig } from '../privsep/config.js';
import { claudeProjectsRoot, resolveTranscriptPath } from './transcript-path.js';

/**
 * The copy, as one script (`node -e`, as the agent under privilege separation). argv: the source
 * file, the destination folder, the session id. A link is never copied as its target: the source
 * file must be a plain file, and the session folder is copied with links kept as links.
 */
const COPY_SCRIPT = `
const fs = require('fs');
const path = require('path');
const [source, destDir, id] = process.argv.slice(1);
const st = fs.lstatSync(source);
if (!st.isFile()) throw new Error('the transcript is not a plain file');
fs.mkdirSync(destDir, { recursive: true });
fs.copyFileSync(source, path.join(destDir, id + '.jsonl'));
const side = path.join(path.dirname(source), id);
let sideStat = null;
try { sideStat = fs.lstatSync(side); } catch {}
if (sideStat && sideStat.isDirectory()) {
  fs.cpSync(side, path.join(destDir, id), { recursive: true, force: true, verbatimSymlinks: true });
}
`;

export interface CarryResult {
  /** The transcript that was copied, or null when the session has no transcript yet (nothing to carry). */
  from: string | null;
  /** The destination file. */
  to: string;
}

/**
 * Copy session `sessionId`'s transcript from wherever it is now (resolved from `fromWorkDir`, then by
 * search) to the folder of `toWorkDir`. Returns `from: null` when there is no transcript. Throws when
 * the copy fails, so the caller can keep the thread where it was.
 */
export function carryClaudeTranscript(
  fromWorkDir: string,
  toWorkDir: string,
  sessionId: string,
  projectsRoot: string = claudeProjectsRoot(),
  cfg: PrivsepConfig | null = privsep(),
): CarryResult {
  if (!/^[A-Za-z0-9-]{1,128}$/.test(sessionId)) throw new Error('bad session id');
  const destDir = path.join(projectsRoot, encodeClaudeProjectDir(toWorkDir, 'darwin'));
  const to = path.join(destDir, `${sessionId}.jsonl`);
  const from = resolveTranscriptPath(fromWorkDir, sessionId, projectsRoot) ?? null;
  if (!from || from === to) return { from, to };
  if (cfg) agentNode(COPY_SCRIPT, [from, destDir, sessionId]);
  else copyInProcess(from, destDir, sessionId);
  return { from, to };
}

/** The same steps as COPY_SCRIPT, in this process (no privilege separation). */
function copyInProcess(source: string, destDir: string, id: string): void {
  if (!fs.lstatSync(source).isFile()) throw new Error('the transcript is not a plain file');
  fs.mkdirSync(destDir, { recursive: true });
  fs.copyFileSync(source, path.join(destDir, `${id}.jsonl`));
  const side = path.join(path.dirname(source), id);
  let isDir = false;
  try { isDir = fs.lstatSync(side).isDirectory(); } catch { /* no session folder */ }
  if (isDir) fs.cpSync(side, path.join(destDir, id), { recursive: true, force: true, verbatimSymlinks: true });
}
