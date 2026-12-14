import { expect, test, vi, beforeEach } from 'vitest';
import { resyncAfterReconnect, resyncIfOwed, resyncIsOwed } from './resync';
import { useThreadStatus } from '../stores/threadStatus';
import { useProjects } from '../stores/projects';
import { useTabs } from '../stores/tabs';
import { useLedgerCard } from '../stores/ledgerCard';
import { api } from '../api/client';

beforeEach(() => {
  useThreadStatus.setState({ byTerminal: {} });
  useProjects.setState({ sessions: [], activeId: null });
  useTabs.setState({ byProject: {} });
  vi.restoreAllMocks();
});

test('drops the stale live-status overlay so a missed settle no longer pins a card as working', async () => {
  // A thread that finished while we were disconnected: the daemon settled its row to
  // 'waiting', but we never got the working→settled event, so live status is frozen 'working'.
  useThreadStatus.setState({ byTerminal: { t1: { status: 'working', threadStatus: 'working', activity: 'Running' } } });
  useProjects.setState({ sessions: [{ id: 'p1', name: 'Alpha' } as any] });
  vi.spyOn(api, 'listTerminals').mockResolvedValue([]);

  await resyncAfterReconnect();

  expect(useThreadStatus.getState().byTerminal).toEqual({});
});

test('re-pulls the authoritative rows for every known project', async () => {
  useProjects.setState({ sessions: [{ id: 'p1', name: 'Alpha' } as any, { id: 'p2', name: 'Beta' } as any] });
  const listTerminals = vi.spyOn(api, 'listTerminals').mockResolvedValue([]);

  await resyncAfterReconnect();

  expect(listTerminals).toHaveBeenCalledWith('p1');
  expect(listTerminals).toHaveBeenCalledWith('p2');
});

test('loads the pinned cards again: a ledger:changed missed while the socket was down', async () => {
  useProjects.setState({ sessions: [{ id: 'p1', name: 'Alpha' } as any] });
  vi.spyOn(api, 'listTerminals').mockResolvedValue([]);
  const reloadAll = vi.spyOn(useLedgerCard.getState(), 'reloadAll').mockResolvedValue();

  await resyncAfterReconnect();

  expect(reloadAll).toHaveBeenCalledTimes(1);
});

test('a failing project reload is swallowed so one dead project cannot abort the resync', async () => {
  useProjects.setState({ sessions: [{ id: 'gone', name: 'Gone' } as any, { id: 'ok', name: 'Ok' } as any] });
  const listTerminals = vi.spyOn(api, 'listTerminals').mockImplementation(async (id: string) => {
    if (id === 'gone') throw new Error('404');
    return [];
  });

  await expect(resyncAfterReconnect()).resolves.toBeUndefined();
  expect(listTerminals).toHaveBeenCalledWith('ok');
});

test('a session:created missed while down: the new project and its threads show after the reconnect', async () => {
  useProjects.setState({ sessions: [{ id: 'p1', name: 'Alpha' } as any] });
  vi.spyOn(api, 'listSessions').mockResolvedValue([{ id: 'p1', name: 'Alpha' } as any, { id: 'pNew', name: 'Fresh' } as any]);
  const listTerminals = vi.spyOn(api, 'listTerminals').mockResolvedValue([]);

  await resyncAfterReconnect();

  expect(useProjects.getState().sessions.map((s) => s.id)).toEqual(['p1', 'pNew']);
  expect(listTerminals).toHaveBeenCalledWith('pNew');
});

test('a failing project reload does not abort the resync', async () => {
  useProjects.setState({ sessions: [{ id: 'p1', name: 'Alpha' } as any] });
  vi.spyOn(api, 'listSessions').mockRejectedValue(new Error('offline'));
  const listTerminals = vi.spyOn(api, 'listTerminals').mockResolvedValue([]);

  await expect(resyncAfterReconnect()).resolves.toBeUndefined();
  expect(listTerminals).toHaveBeenCalledWith('p1');
});

test('loads the stall flags again: a terminal:stall missed while the socket was down', async () => {
  vi.spyOn(api, 'listTerminals').mockResolvedValue([]);
  useThreadStatus.setState({ stalls: { stale: 1 } });
  const listStalls = vi.spyOn(api, 'listStalls').mockResolvedValue([{ terminalId: 't1', stalledSince: 99, lastFrameAt: null }]);

  await resyncAfterReconnect();

  expect(listStalls).toHaveBeenCalledTimes(1);
  expect(useThreadStatus.getState().stalls).toEqual({ t1: 99 });
});

// W2-H: one request after a reconnect, in place of one for each project.
import { afterEach, describe } from 'vitest';
import { resetBootstrapForTest } from './bootstrap';
import { useUsageLimits } from '../stores/usageLimits';

describe('resyncAfterReconnect with the bootstrap (W2-H)', () => {
  const ids = Array.from({ length: 20 }, (_, i) => `p${i + 1}`);
  const row = (id: string, sessionId: string, status = 'waiting') => ({ id, sessionId, label: id, type: 'claude-code', status, config: {} });
  let calls: string[];
  const network = (boot: unknown, old: Record<string, unknown> = {}) => {
    calls = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      const url = String(input);
      calls.push(url);
      if (url.startsWith('/api/bootstrap')) {
        const b = typeof boot === 'function' ? await (boot as () => unknown)() : boot;
        return b === null ? new Response('{}', { status: 404 }) : new Response(JSON.stringify(b), { status: 200 });
      }
      if (url in old) return new Response(JSON.stringify(old[url]), { status: 200 });
      return new Response('[]', { status: 200 });
    }));
  };
  const boot = () => ({
    sessions: ids.map((id) => ({ id, name: id })),
    terminalsByProject: Object.fromEntries(ids.map((id) => [id, [row(`t-${id}`, id)]])),
    stalls: [{ terminalId: 't-p3', stalledSince: 42, lastFrameAt: null }],
    usageSummary: { type: 'usage-limits', at: 9, epoch: 'e9', rev: 4, warnPercent: 70, providers: [], paused: [] },
  });
  beforeEach(() => {
    resetBootstrapForTest();
    useProjects.setState({ sessions: ids.map((id) => ({ id, name: id }) as any), activeId: null });
    useTabs.setState({ byProject: Object.fromEntries(ids.map((id) => [id, [row(`t-${id}`, id, 'working') as any]])), tabSession: {} });
    useThreadStatus.setState({ byTerminal: { 't-p1': { status: 'working' } }, stalls: { old: 1 } });
    useUsageLimits.setState({ summary: null, epoch: null, retired: [], rev: 0 });
    useLedgerCard.setState({ byProject: {} });
  });
  afterEach(() => { resetBootstrapForTest(); vi.unstubAllGlobals(); });

  test('a reconnect sends one request for 20 projects', async () => {
    network(boot());
    await resyncAfterReconnect();
    expect(calls).toEqual(['/api/bootstrap?parts=sessions,terminalsByProject,stalls,usageSummary']);
    // Every project has its rows again, the stall flags and the usage gauge too.
    for (const id of ids) expect(useTabs.getState().byProject[id].map((t) => t.status)).toEqual(['waiting']);
    expect(useThreadStatus.getState().byTerminal).toEqual({});
    expect(useThreadStatus.getState().stalls).toEqual({ 't-p3': 42 });
    expect(useUsageLimits.getState().epoch).toBe('e9');
    expect(useUsageLimits.getState().summary?.warnPercent).toBe(70);
  });

  test('an older daemon (404) gets one list request for each project, as before', async () => {
    network(null, { '/api/sessions': ids.map((id) => ({ id, name: id })) });
    await resyncAfterReconnect();
    expect(calls.filter((u) => /\/terminals$/.test(u))).toHaveLength(20);
    expect(calls).toContain('/api/terminals/stalls');
    expect(calls).toContain('/api/usage-limits/summary');
  });

  test('a project that the answer lacks asks for its own list; the others do not', async () => {
    const b = boot();
    delete (b.terminalsByProject as Record<string, unknown>).p7;
    network(b, { '/api/sessions/p7/terminals': [row('t-p7-net', 'p7')] });
    await resyncAfterReconnect();
    expect(calls).toEqual(['/api/bootstrap?parts=sessions,terminalsByProject,stalls,usageSummary', '/api/sessions/p7/terminals']);
    expect(useTabs.getState().byProject.p7.map((t) => t.id)).toEqual(['t-p7-net']);
  });

  test('a list that an event asked for while the request was in flight is not replaced by the older answer', async () => {
    // The reconnect request is in flight; an event (thread added to p2) makes the app load p2 from the network.
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    network(async () => { await held; return boot(); }, { '/api/sessions/p2/terminals': [row('t-p2', 'p2'), row('t-p2-new', 'p2')] });
    const resync = resyncAfterReconnect();
    await useTabs.getState().loadTabs('p2');
    expect(useTabs.getState().byProject.p2.map((t) => t.id)).toEqual(['t-p2', 't-p2-new']);
    release();
    await resync;
    // p2 keeps the newer list (the resync asked the network for it again); the other 19 came from the one answer.
    expect(useTabs.getState().byProject.p2.map((t) => t.id)).toEqual(['t-p2', 't-p2-new']);
    expect(calls.filter((u) => /\/terminals$/.test(u))).toEqual(['/api/sessions/p2/terminals', '/api/sessions/p2/terminals']);
    expect(useTabs.getState().byProject.p1.map((t) => t.status)).toEqual(['waiting']);
  });
});

// Two resyncs can overlap (the socket drops and opens twice in a row). The older one's answer must not
// replace the lists of the newer one; and a resync that failed must run again at the next chance.
describe('resync generations and a resync owed', () => {
  const row = (id: string, sessionId: string) => ({ id, sessionId, label: id, type: 'claude-code', status: 'waiting', config: {} });
  beforeEach(() => {
    resetBootstrapForTest();
    useProjects.setState({ sessions: [{ id: 'p1', name: 'p1' } as any], activeId: null });
    useTabs.setState({ byProject: { p1: [] }, tabSession: {} });
  });
  afterEach(() => { resetBootstrapForTest(); vi.unstubAllGlobals(); });

  test('an older resync answer does not replace a newer list', async () => {
    let releaseOld!: () => void;
    const held = new Promise<void>((r) => { releaseOld = r; });
    let n = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      const url = String(input);
      if (url.startsWith('/api/bootstrap')) {
        const mine = ++n;
        if (mine === 1) await held;
        const list = mine === 1 ? [row('t-old', 'p1')] : [row('t-old', 'p1'), row('t-new', 'p1')];
        return new Response(JSON.stringify({ sessions: [{ id: 'p1', name: 'p1' }], terminalsByProject: { p1: list }, stalls: [], usageSummary: null }), { status: 200 });
      }
      return new Response('[]', { status: 200 });
    }));
    const older = resyncAfterReconnect();
    const newer = resyncAfterReconnect();
    await newer;
    expect(useTabs.getState().byProject.p1.map((t) => t.id)).toEqual(['t-old', 't-new']);
    releaseOld();
    await older;
    expect(useTabs.getState().byProject.p1.map((t) => t.id)).toEqual(['t-old', 't-new']);
  });

  test('a failed resync runs again at the next socket open', async () => {
    let online = false;
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      const url = String(input);
      if (!online) throw new TypeError('Failed to fetch');
      if (url.startsWith('/api/bootstrap')) {
        return new Response(JSON.stringify({ sessions: [{ id: 'p1', name: 'p1' }], terminalsByProject: { p1: [row('t-1', 'p1')] }, stalls: [], usageSummary: null }), { status: 200 });
      }
      return new Response('[]', { status: 200 });
    }));
    await resyncAfterReconnect();
    expect(useTabs.getState().byProject.p1).toEqual([]);
    expect(resyncIsOwed()).toBe(true);
    online = true;
    await resyncIfOwed(); // the next events-socket open, resume or online event
    expect(useTabs.getState().byProject.p1.map((t) => t.id)).toEqual(['t-1']);
    expect(resyncIsOwed()).toBe(false);
    // Nothing owed: the next chance sends nothing.
    const fetchMock = globalThis.fetch as ReturnType<typeof vi.fn>;
    const before = fetchMock.mock.calls.length;
    await resyncIfOwed();
    expect(fetchMock.mock.calls.length).toBe(before);
  });
});
