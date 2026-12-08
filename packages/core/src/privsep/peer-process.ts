// packages/core/src/privsep/peer-process.ts
// Which process is at the other end of a loopback connection (thread-key binding, design section 6).
//
// On a hosted box every workload runs as the same agent user, so one thread can read another thread's
// key (`/proc/<pid>/environ` of a process of the same user is readable). A key alone must therefore
// not be enough: the daemon accepts a thread's key only from a process that the THREAD started. This
// file finds that process from facts the kernel keeps, never from anything the caller sends:
//
//   1. the connection's client socket in /proc/net/tcp{,6}: the row whose local end is the caller's
//      address and port, and whose remote port is the daemon's own port, names the socket's inode;
//   2. the processes below the thread's root process (the pid the daemon spawned and recorded), from
//      the parent pid of every /proc/<pid>/stat;
//   3. one of those processes holds `socket:[<inode>]` in /proc/<pid>/fd.
//
// Step 3 reads the open files of a process of another user, which the kernel allows the daemon (root)
// only with CAP_SYS_PTRACE. `procCanReadWorkloadFds` says whether this daemon has it; without it the
// binding is off (and the box does not report `thread-keys-v1`).
//
// === AGENT NOTES ===
// - Every read is synchronous and bounded by the number of processes below ONE thread. A box has tens
//   of processes, so a lookup costs about a millisecond. key-binding.ts keeps the holder found for a
//   socket and checks it again on every request (`stillHolds`: one fd listing and the parent chain).
// - All four parts of the connection are compared, and a match must be unique (`clientSocketInode`).
// - Fail closed: an unreadable file, a missing row, a process that is gone: the answer is "no".
// - Linux only. On any other platform `procCanReadWorkloadFds` is false and nothing here runs.
import fs from 'node:fs';
import net from 'node:net';

/** The procfs reads this file uses. Tests replace them. */
export interface ProcReader {
  readFile(file: string): string | null;
  readdir(dir: string): string[] | null;
  readlink(link: string): string | null;
  /** The owner uid of a path, or null. For /proc/<pid>/environ: root (0) when the process is not dumpable. */
  owner?(path: string): number | null;
}

export const realProc: ProcReader = {
  readFile: (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } },
  readdir: (d) => { try { return fs.readdirSync(d); } catch { return null; } },
  readlink: (l) => { try { return fs.readlinkSync(l); } catch { return null; } },
  owner: (p) => { try { return fs.statSync(p).uid; } catch { return null; } },
};

/**
 * True when the process is not dumpable: the kernel then gives its /proc/<pid>/environ, mem and fd to
 * root, and no process of the same user can read its environment or write into its memory. The
 * /proc/<pid> directory itself keeps the process's uid, so it cannot tell. A reader without `owner` (a
 * stand-in) cannot tell: false.
 */
export function notDumpable(pid: number, proc: ProcReader = realProc): boolean {
  return proc.owner?.(`/proc/${pid}/environ`) === 0;
}

/** One address in the canonical form this file compares: dotted IPv4, or eight groups of four hex digits. */
export function canonicalAddress(addr: string): string | null {
  let a = addr.trim().toLowerCase();
  const zone = a.indexOf('%');
  if (zone >= 0) a = a.slice(0, zone);
  if (a.startsWith('[') && a.endsWith(']')) a = a.slice(1, -1);
  if (net.isIPv4(a)) return a;
  if (!net.isIPv6(a)) return null;
  // A dotted tail (::ffff:1.2.3.4) becomes two hex groups.
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(a);
  if (dotted) {
    const b = dotted[1].split('.').map(Number);
    a = `${a.slice(0, -dotted[1].length)}${((b[0] << 8) | b[1]).toString(16)}:${((b[2] << 8) | b[3]).toString(16)}`;
  }
  const [l, r] = a.split('::');
  const left = l ? l.split(':') : [];
  const right = r ? r.split(':') : [];
  const groups = a.includes('::') ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right] : left;
  if (groups.length !== 8) return null;
  const g = groups.map((x) => x.padStart(4, '0'));
  // An IPv4-mapped address is the IPv4 address.
  if (g.slice(0, 5).every((x) => x === '0000') && g[5] === 'ffff') {
    const hi = parseInt(g[6], 16);
    const lo = parseInt(g[7], 16);
    return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  }
  return g.join(':');
}

/**
 * An address of /proc/net/tcp{,6} (`0100007F:1F90`): the kernel prints each 32-bit word in the
 * byte order of the machine (little-endian on every platform a box runs on).
 */
export function procAddress(hex: string): { addr: string; port: number } | null {
  const [h, p] = hex.split(':');
  if (!h || !p || !/^[0-9A-Fa-f]+$/.test(h) || !/^[0-9A-Fa-f]{4}$/.test(p)) return null;
  const port = parseInt(p, 16);
  const word = (w: string): number[] => [6, 4, 2, 0].map((i) => parseInt(w.slice(i, i + 2), 16));
  if (h.length === 8) return { addr: word(h).join('.'), port };
  if (h.length !== 32) return null;
  const bytes: number[] = [];
  for (let i = 0; i < 32; i += 8) bytes.push(...word(h.slice(i, i + 8)));
  const groups: string[] = [];
  for (let i = 0; i < 16; i += 2) groups.push(((bytes[i] << 8) | bytes[i + 1]).toString(16).padStart(4, '0'));
  const addr = canonicalAddress(groups.join(':'));
  return addr ? { addr, port } : null;
}

/** The two ends of a connection the daemon accepted, as its own socket reports them. */
export interface PeerTuple {
  remoteAddress?: string | null;
  remotePort?: number | null;
  localAddress?: string | null;
  localPort?: number | null;
}

/**
 * The inode of the CLIENT socket of a connection the daemon accepted: the ONE row whose local end is
 * the peer (`remoteAddress`:`remotePort`) and whose remote end is the daemon's own end
 * (`localAddress`:`localPort`). All four parts are compared: the daemon listens on every address, and a
 * process can connect to 127.0.0.2 from the same source port as another process's connection to
 * 127.0.0.1 (the kernel keeps only the full 4-tuple unique). Null when no row, or more than one, matches.
 */
export function clientSocketInode(peer: PeerTuple, proc: ProcReader = realProc): string | null {
  if (!peer.remoteAddress || !peer.remotePort || !peer.localAddress || !peer.localPort) return null;
  const wantLocal = canonicalAddress(peer.remoteAddress);
  const wantRemote = canonicalAddress(peer.localAddress);
  if (!wantLocal || !wantRemote) return null;
  const found = new Set<string>();
  let rows = 0;
  for (const table of ['/proc/net/tcp', '/proc/net/tcp6']) {
    const text = proc.readFile(table);
    if (!text) continue;
    for (const line of text.split('\n').slice(1)) {
      const f = line.trim().split(/\s+/);
      if (f.length < 10) continue;
      const local = procAddress(f[1]);
      const remote = procAddress(f[2]);
      if (!local || !remote) continue;
      if (local.port !== peer.remotePort || local.addr !== wantLocal) continue;
      if (remote.port !== peer.localPort || remote.addr !== wantRemote) continue;
      rows++;
      const inode = f[9];
      if (/^[1-9]\d*$/.test(inode)) found.add(inode);
    }
  }
  return rows === 1 && found.size === 1 ? [...found][0] : null;
}

/** The parent pid of a process, from /proc/<pid>/stat (readable for every process). Null when it is gone. */
export function parentPid(pid: number, proc: ProcReader = realProc): number | null {
  const stat = proc.readFile(`/proc/${pid}/stat`);
  if (!stat) return null;
  // `pid (comm) state ppid ...`: comm may hold spaces and parentheses, so split after the LAST `)`.
  const rest = stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/);
  const ppid = Number(rest[1]);
  return Number.isInteger(ppid) && ppid >= 0 ? ppid : null;
}

/** The pids of `root` and of every process below it, now. Empty when `root` is gone. */
export function processTree(root: number, proc: ProcReader = realProc): number[] {
  if (!proc.readFile(`/proc/${root}/stat`)) return [];
  const children = new Map<number, number[]>();
  for (const name of proc.readdir('/proc') ?? []) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    const ppid = parentPid(pid, proc);
    if (ppid === null) continue;
    const list = children.get(ppid) ?? [];
    list.push(pid);
    children.set(ppid, list);
  }
  const out: number[] = [];
  const seen = new Set<number>();
  const queue = [root];
  while (queue.length) {
    const pid = queue.shift()!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    out.push(pid);
    queue.push(...(children.get(pid) ?? []));
  }
  return out;
}

/** Every one of `pids` that holds `socket:[inode]` open (in order); `first` stops at the first. */
export function socketHolders(pids: number[], inode: string, proc: ProcReader = realProc, first = false): number[] {
  const target = `socket:[${inode}]`;
  const out: number[] = [];
  for (const pid of pids) {
    for (const fd of proc.readdir(`/proc/${pid}/fd`) ?? []) {
      if (proc.readlink(`/proc/${pid}/fd/${fd}`) === target) { out.push(pid); if (first) return out; break; }
    }
  }
  return out;
}

/** The first of `pids` that holds `socket:[inode]` open, or null. */
export function socketHolder(pids: number[], inode: string, proc: ProcReader = realProc): number | null {
  return socketHolders(pids, inode, proc, true)[0] ?? null;
}

/**
 * True when the client end of this connection is held by `root` or by a process below it. False for
 * everything else: another thread's process, an orphan that left the tree, a peer outside the box.
 */
export function connectionFromTree(peer: PeerTuple, root: number, proc: ProcReader = realProc): boolean {
  return holderInTree(peer, root, proc) !== null;
}

/**
 * The pid below `root` (or `root` itself) that holds the client end of this connection, with the
 * socket's inode; null when there is none. The caller may keep the answer and check it again cheaply
 * with `stillHolds`.
 */
export function holderInTree(peer: PeerTuple, root: number, proc: ProcReader = realProc): { inode: string; pid: number } | null {
  const all = holdersInTree(peer, root, proc, true);
  return all ? { inode: all.inode, pid: all.pids[0] } : null;
}

/**
 * Every pid below `root` (or `root` itself) that holds the client end of this connection, with the
 * socket's inode; null when there is none. A socket can be shared (a fork, a passed descriptor): a
 * check of the holder must cover each of them, not only the first one found.
 */
export function holdersInTree(peer: PeerTuple, root: number, proc: ProcReader = realProc, first = false): { inode: string; pids: number[] } | null {
  if (!Number.isInteger(root) || root <= 1) return null;
  const inode = clientSocketInode(peer, proc);
  if (!inode) return null;
  const pids = socketHolders(processTree(root, proc), inode, proc, first);
  return pids.length ? { inode, pids } : null;
}

/** True when `pid` still holds `socket:[inode]` and still has `root` as itself or an ancestor. */
export function stillHolds(pid: number, inode: string, root: number, proc: ProcReader = realProc): boolean {
  if (socketHolder([pid], inode, proc) === null) return false;
  let p: number | null = pid;
  for (let hops = 0; p !== null && p > 1 && hops < 64; hops++) {
    if (p === root) return true;
    p = parentPid(p, proc);
  }
  return false;
}

/** CAP_SYS_PTRACE (bit 19) in the effective set of this process: the daemon may read a workload's open files. */
export const CAP_SYS_PTRACE = 19;

export function hasEffectiveCapability(cap: number, proc: ProcReader = realProc): boolean {
  const status = proc.readFile('/proc/self/status');
  const m = status ? /^CapEff:\s*([0-9a-fA-F]+)\s*$/m.exec(status) : null;
  if (!m) return false;
  try { return ((BigInt(`0x${m[1]}`) >> BigInt(cap)) & 1n) === 1n; } catch { return false; }
}

/** Linux, and the daemon holds CAP_SYS_PTRACE: the binding can be checked. */
export function procCanReadWorkloadFds(proc: ProcReader = realProc, platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'linux' && hasEffectiveCapability(CAP_SYS_PTRACE, proc);
}
