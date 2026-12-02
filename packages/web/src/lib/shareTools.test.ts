import { describe, expect, it } from 'vitest';
import { DEFAULT_SHARE_GROUPS, SHARE_DURATIONS, groupsForTools, timeLeft, toolsForGroups, toolsSummary } from './shareTools';

describe('share tool groups', () => {
  it('map each group to the tool names of the spec table', () => {
    expect(toolsForGroups(['read'])).toEqual(['Read', 'Grep', 'Glob', 'LS']);
    expect(toolsForGroups(['web'])).toEqual(['WebSearch', 'WebFetch']);
    expect(toolsForGroups(['edit'])).toEqual(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);
    expect(toolsForGroups(['run'])).toEqual(['Bash', 'BashOutput', 'KillShell']);
    expect(toolsForGroups(['mcp'])).toEqual(['mcp__*']);
  });

  it('keep the table order whatever order the groups come in', () => {
    expect(toolsForGroups(['web', 'read'])).toEqual(['Read', 'Grep', 'Glob', 'LS', 'WebSearch', 'WebFetch']);
  });

  it('default to Read files and Web', () => {
    expect(DEFAULT_SHARE_GROUPS).toEqual(['read', 'web']);
  });

  it('read the groups back from a tools list, a group only when all its names are there', () => {
    expect(groupsForTools(toolsForGroups(['read', 'mcp']))).toEqual(['read', 'mcp']);
    expect(groupsForTools(['Read', 'Grep'])).toEqual([]);
    expect(groupsForTools([])).toEqual([]);
  });

  it('summarise a tools list in group labels', () => {
    expect(toolsSummary(toolsForGroups(['read', 'web']))).toBe('Read files, Web');
    expect(toolsSummary([])).toBe('No tools');
  });
});

describe('share durations', () => {
  it('offer the seven choices, Forever last', () => {
    expect(SHARE_DURATIONS.map((d) => d.label)).toEqual(['30 min', '1 hour', '2 hours', '8 hours', '24 hours', '7 days', 'Forever']);
    expect(SHARE_DURATIONS.at(-1)!.minutes).toBeNull();
  });

  it('say the time left in words', () => {
    const now = 1_000_000;
    expect(timeLeft(null, now)).toBe('No end time');
    expect(timeLeft(now - 1, now)).toBe('Ended');
    expect(timeLeft(now + 30_000, now)).toBe('Less than a minute left');
    expect(timeLeft(now + 4 * 60_000 + 10_000, now)).toBe('4 min left');
    expect(timeLeft(now + 65 * 60_000, now)).toBe('1 h 05 min left');
    expect(timeLeft(now + (2 * 1440 + 180) * 60_000, now)).toBe('2 d 3 h left');
  });
});
