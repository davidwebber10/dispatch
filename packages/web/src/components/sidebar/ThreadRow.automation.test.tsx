import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render } from '@testing-library/react';
import { ProjectCard } from './ProjectCard';
import { useTabs } from '../../stores/tabs';
import { api } from '../../api/client';
import type { Session, Terminal } from '../../api/types';
import { daemonSystemItems } from '../tabs/chat/convItems';

const session: Session = {
  id: 's1', provider: 'claude-code', name: 'proj', notes: '', status: 'waiting',
  workingDir: '/tmp/proj', tags: [], pid: null, createdAt: '2026-12-03T00:00:00.000Z',
  updatedAt: '2026-12-03T00:00:00.000Z', lastActivityAt: '2026-12-03T00:00:00.000Z', archivedAt: null,
};

const thread = (id: string, origin: Terminal['origin']): Terminal => ({
  id, sessionId: 's1', type: 'claude-code', label: id, pid: null, externalId: null, workingDir: null,
  status: 'waiting', createdAt: '2026-12-03T11:00:00.000Z', lastActivityAt: '2026-12-03T11:00:00.000Z',
  config: { transport: 'structured' }, archivedAt: null, sortOrder: 0, origin,
});

beforeEach(() => { vi.spyOn(api, 'listTerminals').mockResolvedValue([]); });
afterEach(() => { vi.restoreAllMocks(); });

describe('ThreadRow automation label', () => {
  it('labels a thread that a host automation run started, and only that one', () => {
    useTabs.setState({
      byProject: { s1: [thread('mine', null), thread('run', { kind: 'automation', id: 'digest', runId: 'r1' })] },
      loading: {},
    } as any);
    render(<ProjectCard session={session} active open onSelectTab={() => {}} />);
    const tag = (id: string) => document.querySelector(`[data-thread-id="${id}"] [data-automation-tag]`);
    expect(tag('mine')).toBeNull();
    expect(tag('run')?.textContent).toBe('Automation');
  });

  it('the daemon\'s automatic answer reads as one notice line', () => {
    const items = daemonSystemItems({ type: 'system', subtype: 'automation_answer', source: 'automation', message: "This is a scheduled run; nobody is watching, so questions can't be answered live." });
    expect(items).toEqual([{ kind: 'notice', text: "Answered automatically: This is a scheduled run; nobody is watching, so questions can't be answered live." }]);
  });
});
