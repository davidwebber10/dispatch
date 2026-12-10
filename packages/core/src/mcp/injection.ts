import * as fs from 'fs';
import * as path from 'path';
import { publishToAgent } from '../privsep/paths.js';
import { OS_HARNESS_TOOL_TIMEOUT_MS } from '../os/os-servers.js';

export interface McpServerSpec {
  name: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
  envVars?: string[];
  /**
   * This server receives the thread key through the environment (per-thread keys, spec 6.3). The key
   * is never a literal in a file or in argv: Claude-style files and Grok and OpenCode configs carry a
   * reference to the variable, the Codex CLI passes the variable through with `env_vars`, and only a
   * Codex Pretty thread config holds the literal (it goes over a pipe to the app-server).
   */
  authEnv?: boolean;
  /**
   * The same server over loopback HTTP (os/os-servers.ts). With `authEnv`, a harness that can send
   * the key as `Authorization: Bearer <reference>` (Claude Code, the Codex CLI with DISPATCH_AUTH,
   * OpenCode) or over a pipe (Codex Pretty) gets this entry and starts no process; any other harness
   * runs `command`/`args` (the stdio bridge). Verified live 2026-11-11: Claude Code 2.1.322 expands
   * `${VAR}` in `headers`, Codex 0.167 reads `bearer_token_env_var` and `http_headers`, OpenCode 1.19
   * expands `{env:VAR}` in `headers`.
   */
  http?: { url: string };
  /** Set on a company-system server (os/os-servers.ts): the OS system id it serves. */
  osSystem?: string;
  /** Set on Dispatch's own server and on the server of a plugin that ships with Dispatch (a root-owned folder). */
  bundled?: boolean;
  /** Set on a server the platform attaches itself (integrations/os-provider.ts, `servers` of its answer). */
  platform?: boolean;
  /** Set on an integration's server: the integration's name. */
  integration?: string;
  /**
   * Set on an integration served by the daemon's shared copy (integrations/shared-proxy.ts): the
   * per-thread server to use instead when the thread has no key of its own. Null: leave the server out
   * for such a thread (an OAuth row with no sign-in, which would open a browser tab).
   */
  sharedFallback?: McpServerSpec | null;
}

/** The servers of a thread that has no key: a shared integration becomes its per-thread fallback, or is left out. */
export function unkeyedSpecs(specs: readonly McpServerSpec[]): McpServerSpec[] {
  const out: McpServerSpec[] = [];
  for (const s of specs) {
    if (s.sharedFallback === undefined) out.push(s);
    else if (s.sharedFallback) out.push(s.sharedFallback);
  }
  return out;
}

/** The variable that carries the key into a server; the Codex CLI view carries a key-file path. */
export type AuthVar = 'DISPATCH_AUTH' | 'DISPATCH_AUTH_FILE';

/** The longest developer_instructions put on a Codex CLI command line (argv is limited by the OS). */
export const CODEX_CLI_INSTRUCTIONS_MAX = 192 * 1024;

export function composeInjection(
  specs: McpServerSpec[],
  opts: {
    configPath: string;
    prompts: string[];
    developerNote?: string | null;
    /** Which variable an authEnv server reads. Default DISPATCH_AUTH. */
    authVar?: AuthVar;
    /** Codex Pretty only: the literal key for the thread config of an authEnv server. */
    codexAuthLiteral?: string;
  },
): { claudeConfigPath: string | null; codexArgs: string[]; systemPrompt: string | null; codexThreadConfig: Record<string, unknown> } {
  const codexArgs: string[] = [];
  // Per-thread `config` for a Codex STRUCTURED thread (thread/start + thread/resume). The shared
  // app-server's argv belongs to whichever thread spawned it first, so per-thread MCP identity
  // (DISPATCH_TERMINAL / DISPATCH_SESSION / DISPATCH_SPAWN_DEPTH) must ride here instead (M3).
  // Dotted keys set one server each and MERGE with the user's config.toml mcp_servers; a thread
  // config also wins over an app-server `-c` — both live-verified on codex-cli 0.156.1.
  const codexThreadConfig: Record<string, unknown> = {};
  let claudeConfigPath: string | null = null;

  if (specs.length > 0) {
    const mcpServers: Record<string, unknown> = {};
    const authVar: AuthVar = opts.authVar ?? 'DISPATCH_AUTH';
    for (const s of specs) {
      // A reference, never the key itself, in the file that Claude reads.
      // A loopback HTTP entry when the key travels as a variable (not a key file): no process.
      if (s.http && s.authEnv && authVar === 'DISPATCH_AUTH') {
        // A company-system server (hosted boxes only): Claude Code waits longer than the box's own wait for OS.
        mcpServers[s.name] = { type: 'http', url: s.http.url, headers: { Authorization: 'Bearer ${DISPATCH_AUTH}' }, ...(s.osSystem ? { timeout: OS_HARNESS_TOOL_TIMEOUT_MS } : {}) };
        codexArgs.push('-c', `mcp_servers.${s.name}.url=${JSON.stringify(s.http.url)}`);
        codexArgs.push('-c', `mcp_servers.${s.name}.bearer_token_env_var="DISPATCH_AUTH"`);
        // Codex Pretty: the thread config goes over a pipe, so it may carry the literal (as below).
        codexThreadConfig[`mcp_servers.${s.name}`] = opts.codexAuthLiteral
          ? { url: s.http.url, http_headers: { Authorization: `Bearer ${opts.codexAuthLiteral}` } }
          : { command: s.command, args: s.args, ...(s.env ? { env: s.env } : {}) };
        continue;
      }
      const fileEnv = s.authEnv ? { ...(s.env ?? {}), [authVar]: '${' + authVar + '}' } : s.env;
      mcpServers[s.name] = { command: s.command, args: s.args, ...(fileEnv ? { env: fileEnv } : {}) };
      codexArgs.push('-c', `mcp_servers.${s.name}.command=${JSON.stringify(s.command)}`);
      codexArgs.push('-c', `mcp_servers.${s.name}.args=${JSON.stringify(s.args)}`);
      if (s.authEnv) codexArgs.push('-c', `mcp_servers.${s.name}.env_vars=${JSON.stringify([...(s.envVars ?? []), authVar])}`);
      else if (s.envVars?.length) codexArgs.push('-c', `mcp_servers.${s.name}.env_vars=${JSON.stringify(s.envVars)}`);
      // Literal env (catalog integrations): Codex parses each -c value as TOML, and a JSON
      // object isn't valid TOML, so set each key via a dotted-path nested override (mirrors
      // Claude's `env`). Skip when envVars is set — that spec (e.g. Doppler) uses `${VAR}`
      // placeholders + Codex `env_vars` pass-through, so a literal `env` would mis-set them.
      if (s.env && (s.authEnv || !s.envVars?.length)) for (const [k, v] of Object.entries(s.env)) codexArgs.push('-c', `mcp_servers.${s.name}.env.${k}=${JSON.stringify(v)}`);
      if (s.authEnv) {
        // The thread config goes to the app-server over a pipe, so it may hold the literal (probe
        // results). Never env_vars: the shared app-server env holds no key to pass through.
        const env = { ...(s.env ?? {}), ...(opts.codexAuthLiteral ? { DISPATCH_AUTH: opts.codexAuthLiteral } : {}) };
        codexThreadConfig[`mcp_servers.${s.name}`] = {
          command: s.command,
          args: s.args,
          ...(Object.keys(env).length ? { env } : {}),
        };
      } else {
        codexThreadConfig[`mcp_servers.${s.name}`] = {
          command: s.command,
          args: s.args,
          ...(s.envVars?.length ? { env_vars: s.envVars } : s.env ? { env: s.env } : {}),
        };
      }
    }
    fs.mkdirSync(path.dirname(opts.configPath), { recursive: true });
    // Owner-only: the file can hold literal integration values. writeFileSync's mode applies only
    // when it creates the file, so tighten an older 0644 file too.
    fs.writeFileSync(opts.configPath, JSON.stringify({ mcpServers }, null, 2), { mode: 0o600 });
    try { fs.chmodSync(opts.configPath, 0o600); } catch { /* best effort on FS that lacks chmod */ }
    publishToAgent(opts.configPath); // privilege separation: the CLI runs as another user
    claudeConfigPath = opts.configPath;
  }

  const note = opts.developerNote?.trim() ? opts.developerNote.trim() : null;
  const sysParts = [...opts.prompts.filter(Boolean), ...(note ? [note] : [])];
  // The Codex CLI gets the same text as every other harness, as its developer instructions (it used to get
  // only the note, so the peer prompt, skills and the memory block never reached a Codex terminal thread).
  // It rides on the command line: past CODEX_CLI_INSTRUCTIONS_MAX, the first parts are dropped until it fits.
  const codexParts = [...sysParts];
  while (codexParts.length > 1 && codexParts.join('\n\n').length > CODEX_CLI_INSTRUCTIONS_MAX) codexParts.shift();
  if (codexParts.length) codexArgs.push('-c', `developer_instructions=${JSON.stringify(codexParts.join('\n\n'))}`);

  return { claudeConfigPath, codexArgs, systemPrompt: sysParts.length ? sysParts.join('\n\n') : null, codexThreadConfig };
}
