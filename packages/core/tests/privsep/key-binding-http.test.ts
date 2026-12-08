// Thread-key binding over real HTTP (privsep/key-binding.ts, docs/hosted-privilege-separation.md
// section 6): the key of thread A is useless from a process of thread B.
//
// Part 1 runs everywhere: the client sockets are this test's own, and a stand-in /proc says which
// thread's process holds each one (the client port picks it). Part 2 runs on Linux only, with the real
// /proc and two real processes: a thread's root process and a process of another thread, each making
// its own connection with the same key. (CI runs on Linux. The test process and its children are the
// same user, so the daemon's CAP_SYS_PTRACE is not needed to read their open files here.)
import { afterEach, describe, expect, test } from 'vitest';
import express from 'express';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { KeyRegistry } from '../../src/auth/principals.js';
import { createPrincipalMiddleware, whoamiHandler } from '../../src/auth/request-principal.js';
import { nullKeyScope, type CallerFacts, type KeyScope } from '../../src/auth/key-scope.js';
import { createKeyBinding } from '../../src/privsep/key-binding.js';
import type { ProcReader } from '../../src/privsep/peer-process.js';

const facts = (id: string): CallerFacts => ({ id, sessionId: 's1', type: 'claude-code', role: null, depth: 0, spawnedBy: null, origin: null, roleRun: false, archived: false, overseer: false });
const scope: KeyScope = { ...nullKeyScope, caller: facts, target: facts };

const servers: http.Server[] = [];
afterEach(() => { for (const s of servers.splice(0)) s.close(); });

async function serve(registry: KeyRegistry, roots: Record<string, number>, proc?: ProcReader, nonDumpableOnly?: () => boolean) {
  const app = express();
  app.use(express.json());
  const logs: string[] = [];
  app.use(createPrincipalMiddleware({
    registry, scope, log: (l) => logs.push(l),
    keyBinding: createKeyBinding({ rootPid: (id) => roots[id] ?? null, ...(proc ? { proc } : {}), ...(nonDumpableOnly ? { nonDumpableOnly } : {}) }),
  }));
  app.get('/api/whoami', whoamiHandler);
  app.post('/api/os/mcp/:system', (_req, res) => res.json({ forwarded: true }));
  const server = http.createServer(app);
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { port: (server.address() as { port: number }).port, logs };
}

/** Client port -> the OTHER pids that hold the same socket (a fork, a passed descriptor). */
const alsoHeldBy = new Map<number, number[]>();

/**
 * One request on a fresh connection. Once the socket is connected, `holder` says which pid holds it (the
 * stand-in /proc reads that map), so each request is made "from" the process the test names. A list
 * names a socket that several processes hold.
 */
function call(port: number, key: string, owner: Map<number, number> | null, holder: number | number[] | null, path = '/api/whoami', method = 'GET'): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      const holders = holder === null ? [] : Array.isArray(holder) ? holder : [holder];
      if (owner && holders.length) { owner.set(socket.localPort!, holders[0]); alsoHeldBy.set(socket.localPort!, holders.slice(1)); }
      const req = http.request({ host: '127.0.0.1', port, path, method, createConnection: () => socket, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' } }, (res) => {
        let s = '';
        res.on('data', (d) => { s += d; });
        res.on('end', () => { socket.destroy(); try { resolve({ status: res.statusCode!, body: JSON.parse(s) }); } catch { resolve({ status: res.statusCode!, body: s }); } });
      });
      req.on('error', reject);
      req.end(method === 'POST' ? JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_customer' } }) : undefined);
    });
    socket.on('error', reject);
  });
}

/** A stand-in /proc: thread A is pid 100 (its MCP server 101), thread B is pid 200 (a shell 201). `owner` maps a client port to the pid that holds it. */
function standInProc(serverPort: () => number, owner: Map<number, number>, dumpable: Set<number> = new Set()): ProcReader {
  const tree: Record<number, number> = { 1: 0, 50: 1, 100: 50, 101: 100, 102: 100, 200: 50, 201: 200, 300: 1 };
  const hex = (n: number) => n.toString(16).toUpperCase().padStart(4, '0');
  const inodeOf = (clientPort: number) => String(70000 + clientPort);
  const holds = (clientPort: number, pid: number) => owner.get(clientPort) === pid || (alsoHeldBy.get(clientPort) ?? []).includes(pid);
  return {
    readFile(f) {
      if (f === '/proc/net/tcp') {
        const rows = [...owner.keys()].map((p, i) => `  ${i}: 0100007F:${hex(p)} 0100007F:${hex(serverPort())} 01 00000000:00000000 00:00000000 00000000  1000 0 ${inodeOf(p)} 1 0 20 4 30 10 -1`);
        return ['  sl  local_address rem_address   st', ...rows].join('\n');
      }
      if (f === '/proc/net/tcp6') return null;
      const m = /^\/proc\/(\d+)\/stat$/.exec(f);
      return m && tree[Number(m[1])] !== undefined ? `${m[1]} (x) S ${tree[Number(m[1])]} 1 1` : null;
    },
    readdir(d) {
      if (d === '/proc') return Object.keys(tree);
      const m = /^\/proc\/(\d+)\/fd$/.exec(d);
      return m ? [...owner.keys()].filter((p) => holds(p, Number(m[1]))).map((p) => String(p)) : null;
    },
    readlink(l) {
      const m = /^\/proc\/(\d+)\/fd\/(\d+)$/.exec(l);
      return m && holds(Number(m[2]), Number(m[1])) ? `socket:[${inodeOf(Number(m[2]))}]` : null;
    },
    // /proc/<pid>/environ belongs to root unless the process is dumpable (then: the agent user, 1000).
    owner(p) {
      const m = /^\/proc\/(\d+)\/environ$/.exec(p);
      return m && tree[Number(m[1])] !== undefined ? (dumpable.has(Number(m[1])) ? 1000 : 0) : null;
    },
  };
}

describe("thread-key binding: thread A's key is unusable from thread B's process", () => {
  test("a dumpable process of the thread (a static program, pid 102) cannot use the thread's key once workloads are proven non-dumpable", async () => {
    const registry = new KeyRegistry();
    const a = registry.mint({ kind: 'thread', terminalId: 'tA' }).key;
    const owner = new Map<number, number>();
    let port = 0;
    let strict = true;
    const s = await serve(registry, { tA: 100 }, standInProc(() => port, owner, new Set([102])), () => strict);
    port = s.port;
    expect((await call(port, a, owner, 101)).status).toBe(200);          // a non-dumpable process of the thread
    const r = await call(port, a, owner, 102);                            // a dumpable one, below the same root
    expect(r.status).toBe(403);
    expect(r.body.error).toBe('key_not_bound');
    // A socket held by several processes of the thread: every holder must be non-dumpable, whichever is found first.
    expect((await call(port, a, owner, [101, 102])).status).toBe(403);
    expect((await call(port, a, owner, [102, 101])).status).toBe(403);
    expect((await call(port, a, owner, [100, 101])).status).toBe(200);
    strict = false;                                                       // before the self-check proved it
    expect((await call(port, a, owner, 102)).status).toBe(200);
  });

  test('Codex Pretty: two Codex threads share the app-server tree (each key counts from the other), but neither key counts from a Claude thread, nor a Claude key from Codex', async () => {
    const registry = new KeyRegistry();
    const cA = registry.mint({ kind: 'thread', terminalId: 'cA' }).key;
    const cB = registry.mint({ kind: 'thread', terminalId: 'cB' }).key;
    const claude = registry.mint({ kind: 'thread', terminalId: 'tC' }).key;
    const owner = new Map<number, number>();
    let port = 0;
    // Both Codex threads record the ONE app-server (pid 100); the Claude thread its own process (200).
    const s = await serve(registry, { cA: 100, cB: 100, tC: 200 }, standInProc(() => port, owner));
    port = s.port;
    // The reason a Codex turn is `user-unbound` (sessions/turn-source.ts): A's key from B's command works.
    expect((await call(port, cA, owner, 101)).status).toBe(200);
    expect((await call(port, cB, owner, 101)).status).toBe(200);
    // The app-server is not below the Claude thread's root, nor the Claude process below the app-server.
    expect((await call(port, cA, owner, 201)).status).toBe(403);
    expect((await call(port, cA, owner, 200)).status).toBe(403);
    expect((await call(port, claude, owner, 101)).status).toBe(403);
    expect((await call(port, claude, owner, 100)).status).toBe(403);
    expect((await call(port, claude, owner, 201)).status).toBe(200);
  });

  test('stand-in /proc: A from A works; A from B, from an orphan, and from an unknown process get 403 key_not_bound', async () => {
    const registry = new KeyRegistry();
    const a = registry.mint({ kind: 'thread', terminalId: 'tA' }).key;
    const b = registry.mint({ kind: 'thread', terminalId: 'tB' }).key;
    const owner = new Map<number, number>();
    let port = 0;
    const s = await serve(registry, { tA: 100, tB: 200 }, standInProc(() => port, owner));
    port = s.port;

    const own = await call(port, a, owner, 101);       // A's MCP server
    expect(own.status).toBe(200);
    expect(own.body).toMatchObject({ kind: 'thread', terminalId: 'tA' });

    const stolen = await call(port, a, owner, 201);    // B's shell, with A's key
    expect(stolen.status).toBe(403);
    expect(stolen.body.error).toBe('key_not_bound');
    // The company tools route never sees the request: it would forward to the platform AS thread A.
    expect((await call(port, a, owner, 201, '/api/os/mcp/crm', 'POST')).status).toBe(403);
    expect((await call(port, a, owner, 101, '/api/os/mcp/crm', 'POST')).status).toBe(200);
    // B's own key from B's process works.
    expect((await call(port, b, owner, 201)).status).toBe(200);
    expect((await call(port, a, owner, 300)).status).toBe(403);   // an orphan (parent: init)
    expect((await call(port, a, owner, null)).status).toBe(403);  // no process holds it
    // A thread with no live process (no root pid): its key counts nowhere.
    const c = registry.mint({ kind: 'thread', terminalId: 'tC' }).key;
    expect((await call(port, c, owner, 101)).status).toBe(403);
    // The refusal is logged once per thread per minute, and never with the key.
    expect(s.logs.some((l) => l.includes('refused the key of thread tA from a process outside that thread'))).toBe(true);
    expect(s.logs.join('\n')).not.toContain(a);
  });

  test('chat and plugin keys are not bound (they have no thread process)', async () => {
    const registry = new KeyRegistry();
    const chat = registry.mint({ kind: 'chat', startedBy: 'user' }).key;
    const s = await serve(registry, {}, standInProc(() => 0, new Map()));
    expect((await call(s.port, chat, null, null)).status).toBe(200);
  });

  // A real process tree with the real /proc: Linux only.
  test.runIf(process.platform === 'linux')('real /proc: the key of thread A from a process of thread B is refused', async () => {
    const registry = new KeyRegistry();
    const a = registry.mint({ kind: 'thread', terminalId: 'tA' }).key;
    const roots: Record<string, number> = {};
    const s = await serve(registry, roots);
    // A thread's root process: it waits for a line on stdin, then makes one request with the key it is given.
    const CLIENT = `
      const http = require('node:http');
      process.stdin.once('data', (line) => {
        const [port, key] = String(line).trim().split(' ');
        http.get({ host: '127.0.0.1', port: Number(port), path: '/api/whoami', agent: false, headers: { authorization: 'Bearer ' + key } }, (res) => {
          let s = ''; res.on('data', (d) => s += d); res.on('end', () => { process.stdout.write(res.statusCode + ' ' + s); process.exit(0); });
        }).on('error', (e) => { process.stdout.write('ERR ' + e.message); process.exit(1); });
      });`;
    const start = () => spawn(process.execPath, ['-e', CLIENT], { stdio: ['pipe', 'pipe', 'inherit'] });
    const run = (child: ReturnType<typeof start>, key: string) => new Promise<string>((resolve) => {
      let out = '';
      child.stdout!.on('data', (d) => { out += d; });
      child.on('exit', () => resolve(out));
      child.stdin!.write(`${s.port} ${key}\n`);
    });
    const procA = start();
    const procB = start();
    roots.tA = procA.pid!;
    roots.tB = procB.pid!;
    const fromB = await run(procB, a);
    expect(fromB.startsWith('403 ')).toBe(true);
    expect(fromB).toContain('key_not_bound');
    const fromA = await run(procA, a);
    expect(fromA.startsWith('200 ')).toBe(true);
    expect(fromA).toContain('"terminalId":"tA"');
  });

  // The socket-confusion case of the review: a process of thread B connects to ANOTHER address of the
  // daemon (127.0.0.2) from the same source port as A's connection. The daemon refuses a bound key on
  // any end but 127.0.0.1 / ::1, and matches the full 4-tuple.
  test.runIf(process.platform === 'linux')('real /proc: a key on a connection to 127.0.0.2 is refused, even from the right tree', async () => {
    const registry = new KeyRegistry();
    const a = registry.mint({ kind: 'thread', terminalId: 'tA' }).key;
    const app = express();
    app.use(createPrincipalMiddleware({ registry, scope, log: () => {}, keyBinding: createKeyBinding({ rootPid: () => process.pid }) }));
    app.get('/api/whoami', whoamiHandler);
    const server = http.createServer(app);
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, '0.0.0.0', r));
    const port = (server.address() as { port: number }).port;
    const get = (host: string) => new Promise<number>((resolve) => {
      http.get({ host, port, path: '/api/whoami', agent: false, headers: { authorization: `Bearer ${a}` } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode!)); }).on('error', () => resolve(0));
    });
    // This test process is the root of "thread A": the right tree, so only the address decides.
    expect(await get('127.0.0.1')).toBe(200);
    expect(await get('127.0.0.2')).toBe(403);
  });
});
