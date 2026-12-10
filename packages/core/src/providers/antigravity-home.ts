import fs from 'fs';
import path from 'path';
import type { McpServerEntry } from './grok-home.js';
import { publishToAgent, publishTreeToAgent } from '../privsep/paths.js';

/**
 * The per-thread folder of an Antigravity thread, passed to `agy` with `--add-dir`.
 *
 * `agy` has no system prompt flag, no per-process MCP flag, and no variable that moves its config
 * folder. It does load rules and MCP servers from every workspace folder, and `--add-dir` adds one:
 *
 *   AGENTS.md                      the system prompt (peer tools, secrets note)
 *   .agents/rules/dispatch-N.md    the rest of a long prompt, `trigger: always_on` (the CLI reads at
 *                                  most 24,000 bytes a file; a handoff replay alone is about 64 KB)
 *   .agents/mcp_config.json        the injected MCP servers
 *
 * The rule locations and the always_on trigger are from the rule documents that agy 1.5.18 carries
 * (GEMINI.md, AGENTS.md, .agents/rules/*.md). A signed-in run must still confirm that the folder of
 * `--add-dir` loads them.
 *
 * So Dispatch writes nothing into `~/.gemini` and nothing into the project. The user's own global
 * Antigravity config still loads.
 *
 * The thread key (DISPATCH_AUTH) is never written here. The `agy` process has it in its
 * environment, and its MCP servers are expected to inherit it. The vendor's documents do not say
 * whether they do: this must be checked against the real CLI.
 */
export interface AntigravityHomeSpec {
  dir: string;
  /** The thread's project folder. agy 1.5.19 runs commands in the workspace folder whose full path
   *  sorts first, and this folder (under the data dir) often sorts before the project: the rules
   *  start with a line that names the project as the working folder (live-checked 2026-11-28). */
  workDir?: string;
  systemPrompt?: string;
  mcpServers?: Record<string, McpServerEntry>;
}

/** The CLI's documented limit for one rules file. */
export const RULES_FILE_MAX_BYTES = 24_000;

/** The folder of the per-thread folders (published to the agent's group when it is made). */
export function antigravityHomesDir(hooksDir: string): string {
  const dir = path.join(hooksDir, 'antigravity-homes');
  fs.mkdirSync(dir, { recursive: true });
  publishToAgent(dir);
  return dir;
}

/** Owner-only. The mode applies on create, so an older file is tightened too. */
function writePrivate(file: string, text: string): void {
  fs.writeFileSync(file, text, { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch { /* best effort on FS that lacks chmod */ }
}

/** The most rule files of one prompt: 1 AGENTS.md and up to 7 rule files, about 190 KB. */
export const RULES_MAX_FILES = 8;
/** The header of a rule file: without it a rule loads only when the model asks for it. */
export const ALWAYS_ON_HEADER = '---\ntrigger: always_on\n---\n';

/** Split `text` into parts of at most `max` bytes, at a line end where possible, never inside a character. */
export function splitRules(text: string, max = RULES_FILE_MAX_BYTES, maxParts = RULES_MAX_FILES): string[] {
  const parts: string[] = [];
  let rest = Buffer.from(text, 'utf8');
  while (rest.length && parts.length < maxParts) {
    let end = Math.min(max, rest.length);
    if (end < rest.length) {
      const newline = rest.lastIndexOf(0x0a, end - 1);
      if (newline > 0) end = newline + 1;
      else while (end > 0 && (rest[end] & 0xc0) === 0x80) end -= 1; // never cut a character
    }
    parts.push(rest.subarray(0, end).toString('utf8'));
    rest = rest.subarray(end);
  }
  return parts;
}

/** The first rule line: where to run commands, and that this folder is not the project. */
function workingFolderRule(spec: AntigravityHomeSpec): string {
  if (!spec.workDir) return '';
  return `WORKING FOLDER: your working folder is ${spec.workDir}. Run every shell command in that folder and read and write files there. `
    + `The folder ${spec.dir} holds only Dispatch's settings for this thread: never run commands in it and never write files to it.`;
}

/** Write (or rewrite) the folder. Returns its path. */
export function writeAntigravityHome(spec: AntigravityHomeSpec): string {
  const agents = path.join(spec.dir, '.agents');
  fs.mkdirSync(agents, { recursive: true });

  // AGENTS.md takes the first part. Each rule file carries the always_on header inside the byte limit.
  const prompt = [workingFolderRule(spec), spec.systemPrompt].filter(Boolean).join('\n\n');
  const head = prompt ? splitRules(prompt, RULES_FILE_MAX_BYTES, 1)[0] ?? '' : '';
  const tail = prompt ? prompt.slice(head.length) : '';
  const ruleParts = tail ? splitRules(tail, RULES_FILE_MAX_BYTES - Buffer.byteLength(ALWAYS_ON_HEADER), RULES_MAX_FILES - 1) : [];
  // A stale prompt from an earlier start must not keep instructing this one.
  const top = path.join(spec.dir, 'AGENTS.md');
  if (head) writePrivate(top, head);
  else fs.rmSync(top, { force: true });
  fs.rmSync(path.join(agents, 'AGENTS.md'), { force: true }); // the second file of builds before rule files
  const rules = path.join(agents, 'rules');
  fs.mkdirSync(rules, { recursive: true });
  for (const name of fs.readdirSync(rules)) if (/^dispatch-\d+\.md$/.test(name)) fs.rmSync(path.join(rules, name), { force: true });
  ruleParts.forEach((part, i) => writePrivate(path.join(rules, `dispatch-${i + 1}.md`), ALWAYS_ON_HEADER + part));

  const servers: Record<string, unknown> = {};
  for (const [name, s] of Object.entries(spec.mcpServers ?? {})) {
    if (typeof s.url === 'string') {
      servers[name] = { serverUrl: s.url, ...(s.headers ? { headers: s.headers } : {}) };
      continue;
    }
    const env = { ...((s.env ?? {}) as Record<string, string>) };
    delete env.DISPATCH_AUTH;
    servers[name] = { command: s.command, args: s.args ?? [], ...(Object.keys(env).length ? { env } : {}) };
  }
  const mcpFile = path.join(agents, 'mcp_config.json');
  if (Object.keys(servers).length) writePrivate(mcpFile, JSON.stringify({ mcpServers: servers }, null, 2));
  else fs.rmSync(mcpFile, { force: true });

  publishTreeToAgent(spec.dir);
  return spec.dir;
}
