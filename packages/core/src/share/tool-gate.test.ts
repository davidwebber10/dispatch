import { describe, expect, test } from 'vitest';
import { DEFAULT_SHARE_TOOLS, TOOL_GROUPS, ViewerTurns, gateDecision, toolAllowed, denyOutput } from './tool-gate.js';

describe('tool groups', () => {
  test('the groups name the tools of the spec table', () => {
    expect(TOOL_GROUPS.read).toEqual(['Read', 'Grep', 'Glob', 'LS']);
    expect(TOOL_GROUPS.web).toEqual(['WebSearch', 'WebFetch']);
    expect(TOOL_GROUPS.edit).toEqual(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);
    expect(TOOL_GROUPS.run).toEqual(['Bash', 'BashOutput', 'KillShell']);
    expect(TOOL_GROUPS.mcp).toEqual(['mcp__*']);
    expect(DEFAULT_SHARE_TOOLS).toEqual(['Read', 'Grep', 'Glob', 'LS', 'WebSearch', 'WebFetch']);
  });
});

describe('toolAllowed', () => {
  test('exact names match; other names do not', () => {
    expect(toolAllowed(['Read', 'Grep'], 'Read')).toBe(true);
    expect(toolAllowed(['Read', 'Grep'], 'Bash')).toBe(false);
    expect(toolAllowed(['Read'], 'read')).toBe(false);
  });
  test('mcp__* matches by prefix', () => {
    expect(toolAllowed(['mcp__*'], 'mcp__github__search')).toBe(true);
    expect(toolAllowed(['mcp__*'], 'Bash')).toBe(false);
    expect(toolAllowed(['mcp__github__*'], 'mcp__github__x')).toBe(true);
    expect(toolAllowed(['mcp__github__*'], 'mcp__jira__x')).toBe(false);
  });
  test('Agent, Task and Skill are blocked unless named', () => {
    for (const t of ['Agent', 'Task', 'Skill']) expect(toolAllowed(DEFAULT_SHARE_TOOLS, t)).toBe(false);
  });
});

describe('gateDecision', () => {
  const turns = new ViewerTurns();
  turns.set('t1', { tools: ['Read', 'Grep'], name: 'Ana' });

  test('no viewer turn: no decision (the route keeps its 204)', () => {
    expect(gateDecision(turns, 't2', { hook_event_name: 'PreToolUse', tool_name: 'Bash' })).toBeNull();
  });
  test('a viewer turn and an allowed tool: no decision', () => {
    expect(gateDecision(turns, 't1', { hook_event_name: 'PreToolUse', tool_name: 'Read' })).toBeNull();
  });
  test('a viewer turn and another event: no decision', () => {
    expect(gateDecision(turns, 't1', { hook_event_name: 'PostToolUse', tool_name: 'Bash' })).toBeNull();
  });
  test('a viewer turn and a tool outside the list: the deny JSON of the spec', () => {
    const d = gateDecision(turns, 't1', { hook_event_name: 'PreToolUse', tool_name: 'Bash' });
    expect(d).toEqual(denyOutput('Ana', ['Read', 'Grep']));
    expect(d?.hookSpecificOutput.hookEventName).toBe('PreToolUse');
    expect(d?.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(d?.hookSpecificOutput.permissionDecisionReason).toContain('Ana');
    expect(d?.hookSpecificOutput.permissionDecisionReason).toContain('Read, Grep');
  });
  test('a missing tool name is denied in a viewer turn', () => {
    expect(gateDecision(turns, 't1', { hook_event_name: 'PreToolUse' })).not.toBeNull();
  });
  test('clear ends the turn', () => {
    const t = new ViewerTurns();
    t.set('x', { tools: [], name: 'B' });
    expect(t.get('x')).not.toBeNull();
    t.clear('x');
    expect(t.get('x')).toBeNull();
  });
});
