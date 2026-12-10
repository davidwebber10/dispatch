import { describe, it, expect } from 'vitest';
import { joinCatalog, searchCatalog, toolForVoice, serverKey } from './catalog.js';

const captured = [
  { name: 'mcp__google__gmail_search', description: 'Search emails by Gmail query syntax.', input_schema: { type: 'object', properties: { query: { type: 'string', description: 'Gmail query' }, max_results: { type: 'number' } }, required: ['query'] } },
  { name: 'mcp__google__gmail_create_draft', description: 'Create a Gmail draft. Does not send the email.', input_schema: { type: 'object', properties: { to: { type: 'string' } } } },
  { name: 'mcp__Mossad__find_meetings', description: 'Lists meetings, newest first.', input_schema: { type: 'object', properties: { query: { type: 'string' } } } },
  { name: 'mcp__plugin_playwright_playwright__browser_close', description: 'Close the page', input_schema: { type: 'object', properties: {} } },
  { name: 'Bash', description: 'Run a shell command', input_schema: {} },
];
const status = [
  { name: 'google', status: 'connected', tools: [{ name: 'gmail_search', annotations: {} }, { name: 'gmail_create_draft', annotations: {} }] },
  { name: 'Mossad', status: 'connected', tools: [{ name: 'find_meetings', annotations: { readOnly: true } }] },
  { name: 'plugin:playwright:playwright', status: 'connected', tools: [{ name: 'browser_close', annotations: { destructive: true, readOnly: true } }] },
];

describe('the voice tool catalog', () => {
  const cat = joinCatalog(captured, status);

  it('joins descriptions with the hints, MCP tools only', () => {
    expect(cat.map((t) => t.name)).not.toContain('Bash');
    expect(cat.find((t) => t.name === 'mcp__Mossad__find_meetings')).toMatchObject({ server: 'Mossad', hints: { readOnly: true }, read: true });
    expect(cat.find((t) => t.name === 'mcp__google__gmail_search')).toMatchObject({ read: true, hints: {} });
    expect(cat.find((t) => t.name === 'mcp__google__gmail_create_draft')?.read).toBe(false);
    // A plugin server's name is written the CLI's way.
    expect(serverKey('plugin:playwright:playwright')).toBe('plugin_playwright_playwright');
    expect(cat.find((t) => t.name.endsWith('browser_close'))).toMatchObject({ hints: { destructive: true }, read: false });
  });

  it('finds tools by words, best first', () => {
    expect(searchCatalog(cat, 'search my email').map((t) => t.name)[0]).toBe('mcp__google__gmail_search');
    expect(searchCatalog(cat, 'meetings').map((t) => t.name)).toEqual(['mcp__Mossad__find_meetings']);
    expect(searchCatalog(cat, 'the of a')).toEqual([]);
    expect(searchCatalog(cat, 'gmail', 1)).toHaveLength(1);
  });

  it('gives the voice a short tool with its inputs and whether it may call it', () => {
    const v = toolForVoice(cat.find((t) => t.name === 'mcp__google__gmail_search')!);
    expect(v).toMatchObject({ name: 'mcp__google__gmail_search', you_may_call_it: expect.stringMatching(/^yes/) });
    expect(Object.keys(v.inputs as object)).toEqual(['query', 'max_results']);
    expect((v.inputs as Record<string, string>).query).toMatch(/^string, required/);
    expect(toolForVoice(cat.find((t) => t.name === 'mcp__google__gmail_create_draft')!).you_may_call_it).toMatch(/^no/);
  });
});
