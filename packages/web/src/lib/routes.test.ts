import { describe, it, expect } from 'vitest';
import { parseRoute, routeHref, sameRoute, type Route } from './routes';

const EVERY: [Route, string][] = [
  [{ view: 'workspace' }, '/'],
  [{ view: 'workspace', projectId: 'p1' }, '/p/p1'],
  [{ view: 'workspace', projectId: 'p1', threadId: 't1' }, '/p/p1/t/t1'],
  [{ view: 'workspace', projectId: 'p1', agentId: 'a1' }, '/p/p1/a/a1'],
  [{ view: 'settings' }, '/settings'],
  [{ view: 'settings', section: 'secrets' }, '/settings/secrets'],
  [{ view: 'settings', section: 'plugins', subPage: 'previews' }, '/settings/plugins/previews'],
  [{ view: 'chat' }, '/chat'],
  [{ view: 'memory' }, '/memory'],
  [{ view: 'memory', cite: { project: 'p1', thread: 't1', from: 12, to: 18 } }, '/memory/p1/t1/12-18'],
  [{ view: 'analytics' }, '/analytics'],
  [{ view: 'automations' }, '/automations'],
  [{ view: 'plugin:previews:history' }, '/x/previews:history'],
];

describe('routes', () => {
  it('parse and href are inverse for every route kind', () => {
    for (const [route, path] of EVERY) {
      expect(routeHref(route, '')).toBe(path);
      expect(parseRoute(path, '')).toEqual(route);
      expect(parseRoute(routeHref(route, ''), '')).toEqual(route);
    }
  });

  it('an id with a character that is not safe in a path survives the round trip', () => {
    const route: Route = { view: 'workspace', projectId: 'a b/c', threadId: 'x?y#z' };
    const path = routeHref(route, '');
    expect(path).toBe('/p/a%20b%2Fc/t/x%3Fy%23z');
    expect(parseRoute(path, '')).toEqual(route);
  });

  it('a base path prefix is removed and added', () => {
    const base = '/u/dw/dispatch';
    for (const [route, path] of EVERY) {
      expect(routeHref(route, base)).toBe(path === '/' ? `${base}/` : base + path);
      expect(parseRoute(routeHref(route, base), base)).toEqual(route);
    }
    // A trailing slash on the base, and the mount point itself without a slash.
    expect(parseRoute('/u/dw/dispatch', '/u/dw/dispatch/')).toEqual({ view: 'workspace' });
    expect(routeHref({ view: 'chat' }, '/u/dw/dispatch/')).toBe('/u/dw/dispatch/chat');
    // A path that only starts with the same letters is not under the base.
    expect(parseRoute('/u/dw/dispatcher/chat', base)).toEqual({ view: 'workspace' });
  });

  it('an unknown path parses as the workspace root', () => {
    for (const path of ['/nope', '/p', '/p/', '/p/p1/q/zz', '/settingsx', '/x', '/api/sessions', '', '/chat/extra', '/p/%E0%A4%A/t/t1']) {
      expect(parseRoute(path, '')).toEqual({ view: 'workspace' });
    }
  });

  it('a memory cite address parses to the Memory view at that thread and range', () => {
    expect(parseRoute('/memory/p1/t1/7', '')).toEqual({ view: 'memory', cite: { project: 'p1', thread: 't1', from: 7, to: 7 } });
    expect(parseRoute('/memory/p%201/t%2F1/3-4', '')).toEqual({ view: 'memory', cite: { project: 'p 1', thread: 't/1', from: 3, to: 4 } });
    expect(routeHref({ view: 'memory', cite: { project: 'p 1', thread: 't/1', from: 3, to: 4 } }, '')).toBe('/memory/p%201/t%2F1/3-4');
    for (const path of ['/memory/p1', '/memory/p1/t1', '/memory/p1/t1/9-3', '/memory/p1/t1/0', '/memory/p1/t1/x', '/memory/p1/t1/1-2-3', '/memory/p1/t1/3-4/x']) {
      expect(parseRoute(path, '')).toEqual({ view: 'workspace' });
    }
  });

  it('a cite of the Chat scope and of a subagent thread parse and print as any cite', () => {
    expect(parseRoute('/memory/chat/chat/3-5', '')).toEqual({ view: 'memory', cite: { project: 'chat', thread: 'chat', from: 3, to: 5 } });
    expect(routeHref({ view: 'memory', cite: { project: 'chat', thread: 'chat', from: 3, to: 5 } }, '')).toBe('/memory/chat/chat/3-5');
    expect(parseRoute('/memory/p1/t1~a1/2-4', '')).toEqual({ view: 'memory', cite: { project: 'p1', thread: 't1~a1', from: 2, to: 4 } });
    expect(routeHref({ view: 'memory', cite: { project: 'p1', thread: 't1~a1', from: 2, to: 4 } }, '')).toBe('/memory/p1/t1~a1/2-4');
  });

  it('a trailing slash is ignored', () => {
    expect(parseRoute('/p/p1/t/t1/', '')).toEqual({ view: 'workspace', projectId: 'p1', threadId: 't1' });
    expect(parseRoute('/settings/', '')).toEqual({ view: 'settings' });
  });

  it('the phone agent path parses', () => {
    expect(parseRoute('/p/s1/a/sched-9', '')).toEqual({ view: 'workspace', projectId: 's1', agentId: 'sched-9' });
  });

  it('sameRoute compares by address', () => {
    expect(sameRoute({ view: 'workspace', projectId: 'p1' }, { view: 'workspace', projectId: 'p1', threadId: undefined })).toBe(true);
    expect(sameRoute({ view: 'workspace', projectId: 'p1' }, { view: 'workspace', projectId: 'p2' })).toBe(false);
    expect(sameRoute({ view: 'settings' }, { view: 'chat' })).toBe(false);
  });
});
