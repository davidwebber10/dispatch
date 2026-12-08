import { describe, expect, test } from 'vitest';
import { canonicalAddress, clientSocketInode, connectionFromTree, hasEffectiveCapability, holderInTree, procAddress, processTree, procCanReadWorkloadFds, stillHolds, type ProcReader } from './peer-process.js';

/** A fake /proc: pid -> { ppid, fds (socket inodes) }, plus the two tcp tables. */
function fakeProc(procs: Record<number, { ppid: number; sockets?: string[] }>, tcp: string[], tcp6: string[] = [], capEff = '0000000000000000'): ProcReader {
  const header = '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode';
  return {
    readFile(f) {
      if (f === '/proc/net/tcp') return [header, ...tcp].join('\n');
      if (f === '/proc/net/tcp6') return [header, ...tcp6].join('\n');
      if (f === '/proc/self/status') return `Name:\tnode\nCapEff:\t${capEff}\n`;
      const m = /^\/proc\/(\d+)\/stat$/.exec(f);
      if (m && procs[Number(m[1])]) return `${m[1]} (some (odd) name) S ${procs[Number(m[1])].ppid} 1 1 0 -1`;
      return null;
    },
    readdir(d) {
      if (d === '/proc') return [...Object.keys(procs), 'self', 'net'];
      const m = /^\/proc\/(\d+)\/fd$/.exec(d);
      if (m && procs[Number(m[1])]) return (procs[Number(m[1])].sockets ?? []).map((_, i) => String(i + 3));
      return null;
    },
    readlink(l) {
      const m = /^\/proc\/(\d+)\/fd\/(\d+)$/.exec(l);
      const p = m ? procs[Number(m[1])] : undefined;
      const inode = p?.sockets?.[Number(m![2]) - 3];
      return inode ? `socket:[${inode}]` : null;
    },
  };
}

// 127.0.0.1:40000 -> 127.0.0.1:3456, inode 9001 (the client end), and the daemon's accepted end.
const ROW_CLIENT = '   0: 0100007F:9C40 0100007F:0D80 01 00000000:00000000 00:00000000 00000000  1000        0 9001 1 0000000000000000 20 4 30 10 -1';
const ROW_SERVER = '   1: 0100007F:0D80 0100007F:9C40 01 00000000:00000000 00:00000000 00000000     0        0 9002 1 0000000000000000 20 4 30 10 -1';
const PEER = { remoteAddress: '::ffff:127.0.0.1', remotePort: 40000, localAddress: '::ffff:127.0.0.1', localPort: 3456 };
// Another process's socket with the SAME source port, connected to 127.0.0.2:3456 (the daemon listens on every address).
const ROW_COLLIDE = '   2: 0100007F:9C40 0200007F:0D80 01 00000000:00000000 00:00000000 00000000  1000        0 9003 1 0000000000000000 20 4 30 10 -1';
const PEER_COLLIDE = { ...PEER, localAddress: '127.0.0.2' };

// Thread A: root 100, its MCP server 101 holds the client socket. Thread B: root 200, a shell 201.
const TREE = { 1: { ppid: 0 }, 50: { ppid: 1 }, 100: { ppid: 50 }, 101: { ppid: 100 }, 200: { ppid: 50 }, 201: { ppid: 200 } };

describe('peer-process: which thread holds a loopback connection', () => {
  test('addresses: IPv4, IPv4-mapped IPv6, and the /proc/net encodings', () => {
    expect(canonicalAddress('::ffff:127.0.0.1')).toBe('127.0.0.1');
    expect(canonicalAddress('127.0.0.1')).toBe('127.0.0.1');
    expect(canonicalAddress('::1')).toBe('0000:0000:0000:0000:0000:0000:0000:0001');
    expect(canonicalAddress('not an address')).toBeNull();
    expect(procAddress('0100007F:0D80')).toEqual({ addr: '127.0.0.1', port: 3456 });
    expect(procAddress('00000000000000000000000001000000:9C40')).toEqual({ addr: '0000:0000:0000:0000:0000:0000:0000:0001', port: 40000 });
    expect(procAddress('0000000000000000FFFF00000100007F:9C40')).toEqual({ addr: '127.0.0.1', port: 40000 });
  });

  test('the client end of the connection is found by the peer address and the daemon port', () => {
    const proc = fakeProc(TREE, [ROW_SERVER, ROW_CLIENT]);
    expect(clientSocketInode(PEER, proc)).toBe('9001');
    expect(clientSocketInode({ ...PEER, localPort: 9999 }, proc)).toBeNull();
    expect(clientSocketInode({ ...PEER, remoteAddress: '10.0.0.9' }, proc)).toBeNull();
    expect(clientSocketInode({ ...PEER, localAddress: undefined }, proc)).toBeNull();
  });

  test('a socket with the same source port to another daemon address is another connection (the full 4-tuple)', () => {
    // A (pid 101) holds 127.0.0.1:40000 -> 127.0.0.1:3456; B (pid 201) holds 127.0.0.1:40000 -> 127.0.0.2:3456.
    const procs = { ...TREE, 101: { ppid: 100, sockets: ['9001'] }, 201: { ppid: 200, sockets: ['9003'] } };
    const proc = fakeProc(procs, [ROW_CLIENT, ROW_COLLIDE]);
    expect(clientSocketInode(PEER, proc)).toBe('9001');
    expect(clientSocketInode(PEER_COLLIDE, proc)).toBe('9003');
    // B's connection (the daemon sees it arrive on 127.0.0.2) is not A's, whatever the key says.
    expect(connectionFromTree(PEER_COLLIDE, 100, proc)).toBe(false);
    expect(connectionFromTree(PEER, 100, proc)).toBe(true);
  });

  test('two rows for one 4-tuple: no answer (fail closed)', () => {
    const procs = { ...TREE, 101: { ppid: 100, sockets: ['9001'] } };
    const dup = ROW_CLIENT.replace(' 9001 ', ' 9004 ');
    expect(clientSocketInode(PEER, fakeProc(procs, [ROW_CLIENT, dup]))).toBeNull();
  });

  test('the holder is checked again: it must still hold the socket and still be below the root', () => {
    const procs: Record<number, { ppid: number; sockets?: string[] }> = { ...TREE, 101: { ppid: 100, sockets: ['9001'] } };
    const proc = fakeProc(procs, [ROW_CLIENT]);
    expect(holderInTree(PEER, 100, proc)).toEqual({ inode: '9001', pid: 101 });
    expect(stillHolds(101, '9001', 100, proc)).toBe(true);
    expect(stillHolds(101, '9001', 200, proc)).toBe(false);
    procs[101] = { ppid: 1, sockets: ['9001'] }; // reparented to init: it left the tree
    expect(stillHolds(101, '9001', 100, fakeProc(procs, [ROW_CLIENT]))).toBe(false);
    procs[101] = { ppid: 100, sockets: [] }; // closed it
    expect(stillHolds(101, '9001', 100, fakeProc(procs, [ROW_CLIENT]))).toBe(false);
  });

  test('a process tree: the root and everything below it', () => {
    expect(processTree(100, fakeProc(TREE, [])).sort()).toEqual([100, 101]);
    expect(processTree(999, fakeProc(TREE, []))).toEqual([]);
  });

  test("thread A's connection counts for A, not for B", () => {
    const procs = { ...TREE, 101: { ppid: 100, sockets: ['9001'] } };
    const proc = fakeProc(procs, [ROW_CLIENT]);
    expect(connectionFromTree(PEER, 100, proc)).toBe(true);
    expect(connectionFromTree(PEER, 200, proc)).toBe(false);
  });

  test("B's process holding the connection (with A's key) does not count for A", () => {
    const procs = { ...TREE, 201: { ppid: 200, sockets: ['9001'] } };
    const proc = fakeProc(procs, [ROW_CLIENT]);
    expect(connectionFromTree(PEER, 100, proc)).toBe(false);
    expect(connectionFromTree(PEER, 200, proc)).toBe(true);
  });

  test('an orphan that left the tree, a missing row, and pid 1 never count', () => {
    const orphan = { ...TREE, 300: { ppid: 1, sockets: ['9001'] } };
    expect(connectionFromTree(PEER, 100, fakeProc(orphan, [ROW_CLIENT]))).toBe(false);
    expect(connectionFromTree(PEER, 100, fakeProc({ ...TREE, 101: { ppid: 100, sockets: ['9001'] } }, []))).toBe(false);
    expect(connectionFromTree(PEER, 1, fakeProc({ ...TREE, 101: { ppid: 100, sockets: ['9001'] } }, [ROW_CLIENT]))).toBe(false);
  });

  test('the capability: CAP_SYS_PTRACE (bit 19) in CapEff, on Linux only', () => {
    expect(hasEffectiveCapability(19, fakeProc({}, [], [], '00000000000800c3'))).toBe(true);
    expect(hasEffectiveCapability(19, fakeProc({}, [], [], '00000000000000c3'))).toBe(false);
    expect(procCanReadWorkloadFds(fakeProc({}, [], [], '00000000000800c3'), 'linux')).toBe(true);
    expect(procCanReadWorkloadFds(fakeProc({}, [], [], '00000000000800c3'), 'darwin')).toBe(false);
  });
});
