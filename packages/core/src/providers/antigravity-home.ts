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
 *   AGENTS.md                 the system prompt (peer tools, secrets note)
 *   .agents/AGENTS.md         the rest of a long prompt (the CLI reads at most 24,000 bytes a file)
 *   .agents/mcp_config.json   the injected MCP servers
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

/** Split `text` into at most two parts of RULES_FILE_MAX_BYTES, at a line end where possible. */
export function splitRules(text: string, max = RULES_FILE_MAX_BYTES): string[] {
  const parts: string[] = [];
  let rest = Buffer.from(text, 'utf8');
  while (rest.length && parts.length < 2) {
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

/** Write (or rewrite) the folder. Returns its path. */
export function writeAntigravityHome(spec: AntigravityHomeSpec): string {
  const agents = path.join(spec.dir, '.agents');
  fs.mkdirSync(agents, { recursive: true });

  const parts = spec.systemPrompt ? splitRules(spec.systemPrompt) : [];
  [path.join(spec.dir, 'AGENTS.md'), path.join(agents, 'AGENTS.md')].forEach((file, i) => {
    // A stale prompt from an earlier start must not keep instructing this one.
    if (parts[i]) writePrivate(file, parts[i]);
    else fs.rmSync(file, { force: true });
  });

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
