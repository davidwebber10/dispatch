import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SHARE_TOOLS, SHARE_DURATIONS, SHARE_TOOL_GROUPS, groupsForTools, mcpServerTool, mcpServersIn, offerableMcpServer,
  formatSharePin, shareLinkWithPin, SHARE_PIN_ALPHABET, timeLeft, toolsForGroups, toolsSummary, withGroup, withoutDanger, needsAsk,
} from './shareTools';

describe('share tool groups (security review)', () => {
  it('map each group to its tool names', () => {
    expect(toolsForGroups(['read'])).toEqual(['Read', 'Grep', 'Glob', 'LS']);
    expect(toolsForGroups(['websearch'])).toEqual(['WebSearch']);
    expect(toolsForGroups(['webfetch'])).toEqual(['WebFetch']);
    expect(toolsForGroups(['edit'])).toEqual(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);
    expect(toolsForGroups(['run'])).toEqual(['Bash', 'BashOutput', 'KillShell']);
  });

  it('keep the table order whatever order the groups come in', () => {
    expect(toolsForGroups(['webfetch', 'read'])).toEqual(['Read', 'Grep', 'Glob', 'LS', 'WebFetch']);
  });

  it('default to no tools', () => {
    expect(DEFAULT_SHARE_TOOLS).toEqual([]);
  });

  it('mark Fetch web pages, Edit and Run as full control', () => {
    expect(SHARE_TOOL_GROUPS.filter((g) => g.danger).map((g) => g.key)).toEqual(['webfetch', 'edit', 'run']);
  });

  it('a full-control tool or any MCP server needs Ask me every time', () => {
    for (const t of [['Bash'], ['Write'], ['Edit'], ['WebFetch'], ['Read', 'mcp__jira__*']]) expect(needsAsk(t)).toBe(true);
    for (const t of [[], ['Read', 'Grep', 'Glob', 'LS'], ['WebSearch']]) expect(needsAsk(t)).toBe(false);
  });

  it('read the groups back from a tools list, a group only when all its names are there', () => {
    expect(groupsForTools(toolsForGroups(['read', 'run']))).toEqual(['read', 'run']);
    expect(groupsForTools(['Read', 'Grep'])).toEqual([]);
    expect(groupsForTools([])).toEqual([]);
  });

  it('add and take away one group, the MCP entries kept', () => {
    const t = withGroup([mcpServerTool('jira')], 'websearch', true);
    expect(t).toEqual(['WebSearch', 'mcp__jira__*']);
    expect(withGroup(t, 'websearch', false)).toEqual(['mcp__jira__*']);
  });

  it('take away the full-control groups', () => {
    expect(withoutDanger(toolsForGroups(['read', 'webfetch', 'edit', 'run']))).toEqual(['Read', 'Grep', 'Glob', 'LS']);
    expect(withoutDanger(['WebSearch', 'mcp__jira__*'])).toEqual(['WebSearch']);
  });

  it('give one entry per MCP server and never a wildcard for every server', () => {
    expect(mcpServerTool('jira')).toBe('mcp__jira__*');
    expect(mcpServersIn(['Read', 'mcp__jira__*', 'mcp__*'])).toEqual(['jira']);
  });

  it('never offer the Dispatch, secrets or Inbox servers', () => {
    for (const s of ['dispatch', 'doppler', 'plugin-previews', 'inbox', 'secrets-vault']) expect(offerableMcpServer(s)).toBe(false);
    expect(offerableMcpServer('Atlassian')).toBe(true);
  });

  it('summarise a tools list in group labels', () => {
    expect(toolsSummary([...toolsForGroups(['read', 'websearch']), 'mcp__jira__*'])).toBe('Read project files, Web search, MCP jira');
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

describe('share PIN', () => {
  it('shows the raw 8 characters as XXXX-XXXX', () => {
    expect(formatSharePin('K7PM3QX9')).toBe('K7PM-3QX9');
    expect(formatSharePin('k7pm3qx9')).toBe('K7PM-3QX9');
    expect(formatSharePin('K7PM-3QX9')).toBe('K7PM-3QX9');
  });
  it('the alphabet has no look-alikes', () => {
    for (const c of 'IL O01') expect(SHARE_PIN_ALPHABET.includes(c)).toBe(false);
    expect(SHARE_PIN_ALPHABET).toHaveLength(31);
  });
  it('Copy link puts the PIN in the fragment only, never in the path or query', () => {
    expect(shareLinkWithPin('https://x.me/a', 'K7PM3QX9')).toBe('https://x.me/a#pin=K7PM3QX9');
    expect(shareLinkWithPin('https://x.me/a', 'k7pm-3qx9')).toBe('https://x.me/a#pin=K7PM3QX9');
    // A link that already has a fragment (the hosted relay key) keeps it; an old pin= is replaced.
    expect(shareLinkWithPin('https://x.me/a#k=abc_DEF', 'K7PM3QX9')).toBe('https://x.me/a#k=abc_DEF&pin=K7PM3QX9');
    expect(shareLinkWithPin('https://x.me/a#pin=AAAAAAAA', 'K7PM3QX9')).toBe('https://x.me/a#pin=K7PM3QX9');
    expect(shareLinkWithPin('', 'K7PM3QX9')).toBe('');
    const u = new URL(shareLinkWithPin('https://x.me/a?q=1', 'K7PM3QX9'));
    expect(u.pathname + u.search).toBe('/a?q=1');
  });
});
