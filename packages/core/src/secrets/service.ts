import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { DopplerClient, type DopplerProject, type DopplerConfig } from './doppler.js';
import { composeInjection, type McpServerSpec } from '../mcp/injection.js';

/**
 * Which threads get DOPPLER_TOKEN in their process environment.
 * `all`: every thread (the behaviour of every version before the scope existed).
 * `opted-in`: only a thread whose config has `secretsEnv: true`.
 * The Doppler MCP tools and the integrations work in both scopes: they read the saved connection.
 */
export type TokenScope = 'all' | 'opted-in';
const isTokenScope = (v: unknown): v is TokenScope => v === 'all' || v === 'opted-in';

export interface DopplerStatus {
  connected: boolean;
  project: string | null;
  config: string | null;
  enabled: boolean;
  readOnly: boolean;
  tokenScope: TokenScope;
}

export interface SetConnectionInput {
  token?: string;
  project?: string;
  config?: string;
  enabled?: boolean;
  readOnly?: boolean;
  tokenScope?: TokenScope;
}

interface StoredConnection {
  token: string | null;
  project: string | null;
  config: string | null;
  enabled: boolean;
  readOnly: boolean;
  /** A file from before the scope existed has no field: that reads as `all`. */
  tokenScope: TokenScope;
}

/** What `read` gives: the connection, plus whether the token is in the file (not only in the daemon's environment). */
interface ReadConnection extends StoredConnection { tokenSaved: boolean }

// From packages/core/{src,dist}/secrets/service.* up to packages/, then into the sibling package.
const DEFAULT_MCP_REL = '../../../doppler-mcp/dist/index.js';

function resolveDefaultMcpPath(): string {
  if (process.env.DISPATCH_DOPPLER_MCP) return process.env.DISPATCH_DOPPLER_MCP;
  try {
    return path.resolve(path.dirname(fileURLToPath(import.meta.url)), DEFAULT_MCP_REL);
  } catch {
    return '';
  }
}

/**
 * Owns the Doppler connection for a host: the bootstrap token (a 0600 file, never
 * returned to clients), the project/config/enabled/readOnly settings, the Doppler
 * API proxy used by the Settings UI, and the spawn-time injection (env + MCP config)
 * that lets Claude Code / Codex agents add & retrieve secrets.
 */
export class SecretsService {
  private readonly filePath: string;
  private readonly mcpConfigPath: string;
  private onChangeCb: (() => void) | null = null;

  constructor(
    private readonly configDir: string,
    private readonly clientFactory: (token: string) => DopplerClient = (t) => new DopplerClient(t),
    private readonly dopplerMcpPath: string = resolveDefaultMcpPath(),
  ) {
    this.filePath = path.join(configDir, 'doppler.json');
    this.mcpConfigPath = path.join(configDir, 'doppler.mcp.json');
  }

  onChange(cb: () => void): void { this.onChangeCb = cb; }

  // --- persistence -------------------------------------------------------
  private read(): ReadConnection {
    let stored: Partial<StoredConnection> = {};
    try { stored = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) ?? {}; } catch { /* none yet */ }
    const tokenSaved = typeof stored.token === 'string' && !!stored.token;
    const token = tokenSaved ? stored.token! : (process.env.DOPPLER_TOKEN || null);
    return {
      token,
      tokenSaved,
      project: stored.project ?? null,
      config: stored.config ?? null,
      enabled: stored.enabled !== false,
      readOnly: stored.readOnly === true,
      tokenScope: isTokenScope(stored.tokenScope) ? stored.tokenScope : 'all',
    };
  }

  /** True when the file holds a `tokenScope` the owner (or a new connection) wrote. */
  private scopeSaved(): boolean {
    try { return isTokenScope(JSON.parse(fs.readFileSync(this.filePath, 'utf8'))?.tokenScope); } catch { return false; }
  }

  private write(c: StoredConnection): void {
    fs.mkdirSync(this.configDir, { recursive: true });
    const { token, project, config, enabled, readOnly, tokenScope } = c;
    fs.writeFileSync(this.filePath, JSON.stringify({ token, project, config, enabled, readOnly, tokenScope }, null, 2), { mode: 0o600 });
    try { fs.chmodSync(this.filePath, 0o600); } catch { /* best effort on FS that lacks chmod */ }
  }

  // --- status / connection ----------------------------------------------
  status(): DopplerStatus {
    const c = this.read();
    return {
      connected: !!c.token && !!c.project && !!c.config,
      project: c.project,
      config: c.config,
      enabled: c.enabled,
      readOnly: c.readOnly,
      tokenScope: c.tokenScope,
    };
  }

  /**
   * Change which threads get the token in their environment. It reaches a thread at its next
   * spawn; a running process keeps the environment it started with.
   */
  setTokenScope(scope: TokenScope): DopplerStatus {
    if (!isTokenScope(scope)) throw new Error('invalid tokenScope');
    const cur = this.read();
    this.write({ ...cur, tokenScope: scope });
    this.refresh();
    return this.status();
  }

  /**
   * Upsert the connection. A non-empty `token` is verified against Doppler before
   * saving; an empty/omitted token preserves the stored one (so the read-only toggle
   * and project/config changes don't require re-entering the token).
   */
  async setConnection(input: SetConnectionInput): Promise<DopplerStatus> {
    if (input.tokenScope !== undefined && !isTokenScope(input.tokenScope)) throw new Error('invalid tokenScope');
    const cur = this.read();
    let token = cur.token;
    // A connection that is made new (no token in the file before, and no scope chosen) starts
    // narrow. A file that already held a token keeps what it had: `all` when it has no field.
    const scope: TokenScope = input.tokenScope
      ?? (this.scopeSaved() || cur.tokenSaved ? cur.tokenScope : 'opted-in');
    if (typeof input.token === 'string' && input.token.trim()) {
      const candidate = input.token.trim();
      if (!(await this.clientFactory(candidate).verify())) throw new Error('Invalid Doppler token');
      token = candidate;
    }
    this.write({
      token,
      project: input.project !== undefined ? (input.project || null) : cur.project,
      config: input.config !== undefined ? (input.config || null) : cur.config,
      enabled: input.enabled !== undefined ? !!input.enabled : cur.enabled,
      readOnly: input.readOnly !== undefined ? !!input.readOnly : cur.readOnly,
      tokenScope: scope,
    });
    this.refresh();
    return this.status();
  }

  disconnect(): DopplerStatus {
    try { fs.rmSync(this.filePath, { force: true }); } catch { /* ignore */ }
    try { fs.rmSync(this.mcpConfigPath, { force: true }); } catch { /* ignore */ }
    this.refresh();
    return this.status();
  }

  // --- Doppler proxy (Settings UI) --------------------------------------
  private requireClient(): DopplerClient {
    const token = this.read().token;
    if (!token) throw new Error('Doppler is not connected');
    return this.clientFactory(token);
  }

  // These are `async` so guard violations surface as rejected promises (not sync throws).
  async listProjects(): Promise<DopplerProject[]> { return this.requireClient().listProjects(); }
  async listConfigs(project: string): Promise<DopplerConfig[]> {
    if (!project) throw new Error('project is required');
    return this.requireClient().listConfigs(project);
  }
  /**
   * Names only, for the configured project/config. A different pair is refused so the
   * route cannot be used to read another config the token happens to reach. Values are
   * read one at a time through getSecret.
   */
  async listSecrets(project?: string, config?: string): Promise<Array<{ name: string }>> {
    const c = this.read();
    if (!c.project || !c.config) throw new Error('project and config are required');
    if ((project && project !== c.project) || (config && config !== c.config)) {
      throw new Error('invalid project or config: only the configured pair can be listed');
    }
    const all = await this.requireClient().listSecrets(c.project, c.config);
    return all.map((s) => ({ name: s.name }));
  }

  /** Resolve a single secret's value by name (server-side use, and the explicit reveal route in routes/secrets.ts). */
  async getSecret(name: string): Promise<string | null> {
    const c = this.read();
    if (!c.token || !c.project || !c.config) throw new Error('Doppler is not connected');
    const v = await this.clientFactory(c.token).getSecret(c.project, c.config, name);
    if (v && v.length >= 8) { this.seenValues.add(v); if (this.seenValues.size > 500) this.seenValues.delete(this.seenValues.values().next().value as string); }
    return v;
  }

  /** The values this daemon has fetched from Doppler, and the token: share/mask.ts masks them in shared threads. */
  private readonly seenValues = new Set<string>();
  knownValues(): string[] {
    const token = this.read().token;
    return [...this.seenValues, ...(token ? [token] : [])];
  }

  async setSecret(name: string, value: string): Promise<void> {
    const c = this.read();
    if (!c.project || !c.config) throw new Error('project and config are required');
    if (c.readOnly) throw new Error('secrets are read-only');
    return this.requireClient().setSecret(c.project, c.config, name, value);
  }
  async deleteSecret(name: string): Promise<void> {
    const c = this.read();
    if (!c.project || !c.config) throw new Error('project and config are required');
    if (c.readOnly) throw new Error('secrets are read-only');
    return this.requireClient().deleteSecret(c.project, c.config, name);
  }

  // --- spawn-time injection for Claude/Codex ----------------------------
  /**
   * Env in every spawned CLI: the project, the config and the read-only flag. The token is here
   * only with scope `all`. With `opted-in` it is in no shared env; `getThreadTokenEnv` adds it
   * to the one process of a thread the owner turned on.
   */
  getBaseSpawnEnv(): Record<string, string> {
    const c = this.read();
    if (!c.token || !c.project || !c.config || !c.enabled) return {};
    return {
      ...(c.tokenScope === 'all' ? { DOPPLER_TOKEN: c.token } : {}),
      DOPPLER_PROJECT: c.project,
      DOPPLER_CONFIG: c.config,
      DOPPLER_READ_ONLY: c.readOnly ? '1' : '0',
    };
  }

  /** `{ DOPPLER_TOKEN }` for a thread whose config says `secretsEnv: true`, with scope `opted-in`; otherwise `{}`. */
  getThreadTokenEnv(config: { secretsEnv?: boolean }): Record<string, string> {
    if (config?.secretsEnv !== true) return {};
    const c = this.read();
    if (!c.token || !c.project || !c.config || !c.enabled || c.tokenScope !== 'opted-in') return {};
    return { DOPPLER_TOKEN: c.token };
  }

  private active(): boolean {
    const c = this.read();
    return !!c.token && !!c.project && !!c.config && c.enabled
      && !!this.dopplerMcpPath && fs.existsSync(this.dopplerMcpPath);
  }

  /**
   * How the Doppler MCP server starts. It reads the saved connection (token, project, config,
   * read-only) from `--secrets-dir`, as the integration launcher does, so no config file and no
   * CLI environment has to carry the token for it. One case keeps the old shape: a token that is
   * only in the daemon's own environment is in no file, so the server gets it by reference.
   */
  private mcpLaunch(): { args: string[]; env?: Record<string, string>; envVars?: string[] } {
    if (this.read().tokenSaved) return { args: [this.dopplerMcpPath, '--secrets-dir', this.configDir] };
    return {
      args: [this.dopplerMcpPath],
      env: { DOPPLER_TOKEN: '${DOPPLER_TOKEN}', DOPPLER_PROJECT: '${DOPPLER_PROJECT}', DOPPLER_CONFIG: '${DOPPLER_CONFIG}', DOPPLER_READ_ONLY: '${DOPPLER_READ_ONLY}' },
      envVars: ['DOPPLER_TOKEN', 'DOPPLER_PROJECT', 'DOPPLER_CONFIG', 'DOPPLER_READ_ONLY'],
    };
  }

  /** Write (and return the path to) the Claude `--mcp-config` file. It holds no token and no reference to one. */
  ensureClaudeMcpConfig(): string | null {
    if (!this.active()) return null;
    const launch = this.mcpLaunch();
    const cfg = {
      mcpServers: {
        doppler: { command: 'node', args: launch.args, ...(launch.env ? { env: launch.env } : {}) },
      },
    };
    fs.mkdirSync(this.configDir, { recursive: true });
    fs.writeFileSync(this.mcpConfigPath, JSON.stringify(cfg, null, 2));
    return this.mcpConfigPath;
  }

  /**
   * Standing instruction appended to a spawned agent's system prompt so it knows
   * to keep secrets in Doppler (via the MCP tools) rather than hardcoding them.
   * Null unless Doppler is active, so agents are never told to use a server that
   * isn't wired in.
   */
  getSystemPrompt(): string | null {
    if (!this.active()) return null;
    const c = this.read();
    const base =
      `This workspace uses Doppler for secrets management (project "${c.project}", config "${c.config}"). ` +
      `A "doppler" MCP server is available to you; doppler_list_secrets lists the secret names only (no values). ` +
      `Use the "doppler" MCP tools to find and check secrets. ` +
      `When a command needs an API key, token, password, or other secret: If \`$DOPPLER_TOKEN\` is set in the shell, prefer ` +
      `\`doppler run --project ${c.project} --config ${c.config} -- <command>\`, ` +
      `so the value goes into the process env instead of this transcript. If it is not set, the owner can turn on ` +
      `the Doppler token for this thread in the thread menu; never ask for the token itself. The command must read the secret from its ` +
      `own environment (a tool that reads an env var, or a config that references it); never expand \`$NAME\` into ` +
      `a command argument or inside \`sh -c\`, because every process's arguments are visible on this machine. ` +
      `doppler_get_secret checks whether a secret exists; it returns the value only with reveal: true, which you ` +
      `set only when the user asks to see the value. ` +
      (c.readOnly ? '' : `Store new secrets with doppler_set_secret. `) +
      `Never hardcode secrets, write them to .env files, or commit them to the repo.`;
    return c.readOnly
      ? `${base} Secrets are read-only here: retrieve them but do not create, modify, or delete.`
      : base;
  }

  getServerSpec(): McpServerSpec | null {
    if (!this.active()) return null;
    return { name: 'doppler', command: 'node', ...this.mcpLaunch() };
  }

  getInjection(): { claudeConfigPath: string | null; codexArgs: string[]; systemPrompt: string | null } {
    const spec = this.getServerSpec();
    return composeInjection(spec ? [spec] : [], { configPath: this.mcpConfigPath, prompts: [this.getSystemPrompt() ?? ''] });
  }

  private refresh(): void {
    try { this.ensureClaudeMcpConfig(); } catch { /* ignore */ }
    this.onChangeCb?.();
  }
}
