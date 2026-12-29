import { describe, it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { writeOpencodeConfig } from './opencode-config.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-config-'));
const read = (p: string) => JSON.parse(fs.readFileSync(p, 'utf8')) as Record<string, unknown>;

describe('writeOpencodeConfig', () => {
  const mcpServers = { dispatch: { command: 'node', args: ['agency.js'] } };

  it('writes the model and the MCP servers for a tool-capable model', () => {
    const cfg = read(writeOpencodeConfig({ dir: tmp(), model: 'openrouter/~z-ai/glm-latest', mcpServers }));
    expect(cfg.model).toBe('openrouter/~z-ai/glm-latest');
    expect(cfg.permission).toEqual({ edit: 'allow', bash: 'allow', webfetch: 'allow' });
    expect(cfg.tools).toBeUndefined();
    expect((cfg.mcp as Record<string, unknown>).dispatch).toMatchObject({ type: 'local', command: ['node', 'agency.js'] });
  });

  it('only preauthorizes exact Ask reads and in-thread displays in hosted smart mode', () => {
    const base = {
      company: { baseUrl: 'http://localhost/v1', wire: 'messages' as const },
      dir: tmp(), model: 'kimi-k3-1-pro', smart: true,
      osServers: ['os-data', 'display', 'finance'],
      askSystems: [{ name: 'data' }, { name: 'os-data', osSystem: 'data' },
        { name: 'display', osSystem: 'display' }, { name: 'finance', osSystem: 'finance' }],
    };
    const permission = (overrides = {}) => read(writeOpencodeConfig({ ...base, ...overrides })).permission as Record<string, unknown>;
    const p = permission();
    for (const name of ['os-data_query_business_metrics', 'os-data_lookup_definition', 'os-data_query', 'display_numbers', 'display_table']) {
      expect(p[name]).toBe('allow');
    }
    for (const name of ['data_lookup_definition', 'os-data_export', 'os-data_update', 'finance_query', 'display_send']) {
      expect(p[name]).toBeUndefined();
    }
    expect(p['*']).toBe('ask');
    expect(permission({ escalate: true })['os-data_query']).toBeUndefined();
    expect(permission({ company: undefined })['os-data_query']).toBeUndefined();
    expect(permission({ toolsDisabled: true })).toEqual({ '*': 'deny' });
  });

  it('turns every tool off and drops the MCP servers for a chat-only model', () => {
    const cfg = read(writeOpencodeConfig({ dir: tmp(), model: 'openrouter/cognitivecomputations/dolphin-mistral-24b-venice-edition', mcpServers, toolsDisabled: true }));
    // Verified live over `opencode acp`: a permission block that denies every tool is what
    // keeps the tool list out of the request. The deprecated `tools: {"*": false}` is NOT
    // enough — any `permission: { bash: 'allow' }` beside it re-enables that tool, and
    // OpenRouter answers "No endpoints found that support tool use. Try disabling bash".
    expect(cfg.permission).toEqual({ '*': 'deny' });
    expect(cfg.tools).toBeUndefined();
    expect(cfg.mcp).toBeUndefined();
    expect(cfg.model).toBe('openrouter/cognitivecomputations/dolphin-mistral-24b-venice-edition');
  });
});
