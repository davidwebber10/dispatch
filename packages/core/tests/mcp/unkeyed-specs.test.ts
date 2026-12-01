import { describe, it, expect } from 'vitest';
import { unkeyedSpecs, type McpServerSpec } from '../../src/mcp/injection.js';

describe('unkeyedSpecs (a thread with no key of its own)', () => {
  it('a shared integration becomes its per-thread fallback, or is left out; other servers stay', () => {
    const plain: McpServerSpec = { name: 'fs', command: 'x', args: [] };
    const fallback: McpServerSpec = { name: 'docs', command: 'npx', args: ['-y', 'mcp-remote@0.14.3', 'https://mcp.example.com/mcp'] };
    const shared: McpServerSpec = { name: 'docs', command: 'node', args: ['/b.js'], authEnv: true, http: { url: 'http://127.0.0.1:1/api/integrations/mcp/docs' }, sharedFallback: fallback };
    const signedOut: McpServerSpec = { ...shared, name: 'other', sharedFallback: null };
    expect(unkeyedSpecs([plain, shared, signedOut])).toEqual([plain, fallback]);
  });
});
