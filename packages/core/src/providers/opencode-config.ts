import fs from 'fs';
import path from 'path';
import type { McpServerEntry } from './grok-home.js';
import { OPENCODE_DEFAULT_MODEL } from './opencode.js';
import { opencodeSmartPermission } from '../os/approvals.js';
import { publishToAgent, publishTreeToAgent } from '../privsep/paths.js';

/**
 * Writes the per-thread OpenCode config an `opencode acp` child runs under, pointed at via
 * the OPENCODE_CONFIG env var (verified live: its `model` beats the user's global default).
 * This is OpenCode's analogue of writeGrokHome — everything Dispatch injects per thread in
 * one file:
 *
 *   model         the picked OpenRouter model (OPENCODE_DEFAULT_MODEL when none picked)
 *   permission    'allow' everywhere for an autonomous thread; 'ask' when supervised, which
 *                 makes OpenCode raise ACP session/request_permission — the SAME membrane
 *                 the Grok manager answers (grok-manager.ts handleApproval)
 *   instructions  the system prompt (peer tools, Doppler note), written to rules.md beside
 *                 the config — OpenCode takes instruction FILES, not inline text
 *   mcp           the injected MCP servers (Doppler secrets, the agency peer server), in
 *                 OpenCode's own {type:'local', command:[...]} shape
 *
 * No home dir dance is needed (unlike GROK_HOME): OPENCODE_CONFIG replaces only the config,
 * while auth (~/.local/share/opencode/auth.json) and session storage stay global — which is
 * exactly what a resume needs.
 */
export interface OpencodeConfigSpec {
  /** The per-thread directory the config (and rules.md) is written into. Created if absent. */
  dir: string;
  model?: string;
  /** A company thread has exactly one provider. The key stays in its env. */
  company?: { baseUrl: string; wire: 'messages' | 'responses' };
  /** True when the thread is supervised — tools surface as permission requests. */
  escalate?: boolean;
  /** Smart approvals: the static rule set of os/approvals.ts (opencodeSmartPermission), rule-based. */
  smart?: boolean;
  systemPrompt?: string;
  mcpServers?: Record<string, McpServerEntry>;
  /** The company-system servers among `mcpServers` (smart approvals let their read tools run). */
  osServers?: readonly string[];
  /** Broker identity of the hosted Ask servers, after resolving name collisions. */
  askSystems?: readonly { name: string; osSystem?: string }[];
  /**
   * True when the model has no tool-capable endpoint (settings/model-capabilities.ts). The
   * config then DENIES every tool (`permission: {"*": "deny"}` — built-ins and MCP alike)
   * and skips the MCP block, so the request reaches the provider with no tool list and the
   * thread runs chat-only. Verified live over `opencode acp` against OpenRouter 2026-10-06
   * with cognitivecomputations/dolphin-mistral-24b-venice-edition: with any tool left on it
   * fails with "No endpoints found that support tool use"; with this block it answers.
   * NOT the deprecated `tools: {"*": false}`: the permission block wins over it, so the
   * usual `bash: 'allow'` beside it re-enabled bash and the request still failed.
   */
  toolsDisabled?: boolean;
}

/** The folder of the per-thread OpenCode configs (published to the agent's group when it is made). */
export function opencodeHomesDir(hooksDir: string): string {
  const dir = path.join(hooksDir, 'opencode-homes');
  fs.mkdirSync(dir, { recursive: true });
  publishToAgent(dir);
  return dir;
}

export function writeOpencodeConfig(spec: OpencodeConfigSpec): string {
  fs.mkdirSync(spec.dir, { recursive: true });

  const mode = spec.escalate ? 'ask' : 'allow';
  const cfg: Record<string, unknown> = {
    $schema: 'https://opencode.ai/config.json',
    model: spec.model || OPENCODE_DEFAULT_MODEL,
    permission: spec.toolsDisabled ? { '*': 'deny' } : spec.smart && !spec.escalate ? opencodeSmartPermission(spec.osServers, spec.company ? spec.askSystems : undefined) : { edit: mode, bash: mode, webfetch: mode },
  };

  if (spec.company) {
    if (!spec.model) throw new Error('A company model is required.');
    cfg.model = cfg.small_model = `polywood/${spec.model}`;
    cfg.enabled_providers = ['polywood'];
    cfg.share = 'disabled';
    cfg.autoupdate = false;
    cfg.provider = { polywood: {
      npm: spec.company.wire === 'responses' ? '@ai-sdk/openai' : '@ai-sdk/anthropic',
      options: {
        baseURL: spec.company.baseUrl, apiKey: '{env:DISPATCH_AUTH}',
        headers: { Authorization: 'Bearer {env:DISPATCH_AUTH}' },
      },
      models: { [spec.model]: { name: spec.model, tool_call: true, limit: { context: 200000, output: 32000 } } },
    } };
  }

  const rulesPath = path.join(spec.dir, 'rules.md');
  if (spec.systemPrompt) {
    // Owner-only: the config and the rules sit beside a thread's key reference. Mode applies on
    // create, so tighten an older 0644 file too.
    fs.writeFileSync(rulesPath, spec.systemPrompt, { mode: 0o600 });
    try { fs.chmodSync(rulesPath, 0o600); } catch { /* best effort on FS that lacks chmod */ }
    cfg.instructions = [rulesPath];
  } else if (fs.existsSync(rulesPath)) {
    // Stale rules from a previous spawn must not keep instructing this one.
    fs.rmSync(rulesPath, { force: true });
  }

  if (!spec.toolsDisabled && spec.mcpServers && Object.keys(spec.mcpServers).length > 0) {
    const mcp: Record<string, unknown> = {};
    for (const [name, s] of Object.entries(spec.mcpServers)) {
      // A loopback HTTP entry (a company system, os/os-servers.ts): OpenCode's `remote` shape.
      if (typeof s.url === 'string') {
        mcp[name] = { type: 'remote', url: s.url, enabled: true, ...(s.headers && typeof s.headers === 'object' ? { headers: s.headers } : {}) };
        continue;
      }
      mcp[name] = {
        type: 'local',
        command: [s.command, ...(s.args ?? [])].filter((p): p is string => typeof p === 'string' && p.length > 0),
        enabled: true,
        ...(s.env ? { environment: s.env } : {}),
      };
    }
    cfg.mcp = mcp;
  }

  const cfgPath = path.join(spec.dir, 'opencode.json');
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  try { fs.chmodSync(cfgPath, 0o600); } catch { /* best effort on FS that lacks chmod */ }
  // Privilege separation: the harness reads this as another user (and cannot change it: the
  // permission block above is what its approvals rest on).
  publishTreeToAgent(spec.dir);
  return cfgPath;
}
