import { describe, it, expect } from 'vitest';
import os from 'os';
import { PTYManager } from '../../src/pty/manager.js';

/**
 * Integration test: drives a real PTY through node-pty so the spawn → data →
 * exit wiring in PTYManager is exercised against the actual native addon.
 * This is the regression guard for the node-pty 0.10.x → 1.x migration
 * (the `.on('data')`/`.on('exit')` → `.onData`/`.onExit` API change).
 */
describe('PTYManager (real PTY)', () => {
  it('carries the pid of the exiting process in its exit event', async () => {
    const manager = new PTYManager();
    const exited = new Promise<number>((resolve) => {
      manager.on('exit', (_id: string, _code: number, pid: number) => resolve(pid));
    });
    const pid = manager.spawn('sess-pid', '/bin/sh', ['-c', 'exit 0'], os.tmpdir());
    expect(await exited).toBe(pid);
  });

  it('streams process output and reports the exit code', async () => {
    const manager = new PTYManager();
    const chunks: string[] = [];

    manager.on('data', (_sessionId: string, data: string) => {
      chunks.push(data);
    });

    const exited = new Promise<number>((resolve) => {
      manager.on('exit', (_sessionId: string, exitCode: number) => resolve(exitCode));
    });

    // Print a known marker, then exit with a distinctive non-zero code.
    const pid = manager.spawn('sess-1', '/bin/sh', ['-c', 'printf MARKER; exit 7'], os.tmpdir());
    expect(pid).toBeGreaterThan(0);

    const exitCode = await exited;

    expect(chunks.join('')).toContain('MARKER');
    expect(exitCode).toBe(7);
    // PTY should be reaped from the live set once it exits.
    expect(manager.isAlive('sess-1')).toBe(false);
  }, 10_000);

  it('nudgeRepaint wiggles the PTY size (SIGWINCH) and restores it', async () => {
    const manager = new PTYManager();
    const chunks: string[] = [];
    manager.on('data', (_id: string, data: string) => chunks.push(data));

    // A shell that reports every SIGWINCH it receives.
    manager.spawn('sess-w', '/bin/sh', ['-c', 'trap "echo GOT-WINCH" WINCH; while :; do sleep 0.05; done'], os.tmpdir());
    await new Promise((r) => setTimeout(r, 300)); // let the trap install
    manager.resize('sess-w', 100, 40);
    await new Promise((r) => setTimeout(r, 200));
    chunks.length = 0;

    manager.nudgeRepaint('sess-w');
    await new Promise((r) => setTimeout(r, 500));

    // Two size changes → two SIGWINCHes (wiggle out + restore).
    const winches = chunks.join('').match(/GOT-WINCH/g) ?? [];
    expect(winches.length).toBeGreaterThanOrEqual(2);
    manager.kill('sess-w');
  }, 10_000);

  // 2026-12-30: with one row MORE than the viewer, the app draws one row too many and each nudge leaves a copy
  // of a line in the viewer's scrollback (the phone's ghost lines).
  it('nudgeRepaint never makes the PTY taller than the viewer, and says each size to the viewers and the ring', async () => {
    const manager = new PTYManager();
    const grids: { cols: number; rows: number }[] = [];
    manager.on('grid', (_id: string, g: { cols: number; rows: number }) => grids.push(g));
    manager.spawn('sess-g', '/bin/sh', ['-c', 'trap "stty size" WINCH; while :; do sleep 0.05; done'], os.tmpdir());
    await new Promise((r) => setTimeout(r, 300));
    manager.resize('sess-g', 45, 24);
    await new Promise((r) => setTimeout(r, 200));
    manager.nudgeRepaint('sess-g');
    await new Promise((r) => setTimeout(r, 400));
    expect(grids).toEqual([{ cols: 45, rows: 24 }, { cols: 45, rows: 23 }, { cols: 45, rows: 24 }]);
    const { data, sizes } = manager.getBufferSlice('sess-g');
    expect(sizes.map((s) => s.rows)).toEqual([24, 23, 24]);
    // Each part of the ring holds what the app wrote at that size.
    expect(data.slice(sizes[1].at, sizes[2].at)).toContain('23 45');
    expect(data.slice(sizes[2].at)).toContain('24 45');
    manager.kill('sess-g');
  }, 10_000);

  // 2026-12-30: a viewer that attaches at a new height resizes, then asks for a nudge in the same moment. The app
  // answered with a frame for the taller size while the nudge had already told the viewers the shorter one, and
  // each such open left one more copy of a line.
  it('nudgeRepaint does nothing right after a resize, which repaints by itself', async () => {
    const manager = new PTYManager();
    manager.spawn('sess-n', '/bin/sh', ['-c', 'while :; do sleep 0.05; done'], os.tmpdir());
    manager.resize('sess-n', 45, 25);
    await new Promise((r) => setTimeout(r, 300));
    const rows: number[] = [];
    manager.on('grid', (_id: string, g: { rows: number }) => rows.push(g.rows));
    manager.resize('sess-n', 45, 28);
    manager.nudgeRepaint('sess-n');
    await new Promise((r) => setTimeout(r, 300));
    expect(rows).toEqual([28]);
    // A resize to the size it already has repaints nothing: the nudge is still needed.
    manager.resize('sess-n', 45, 28);
    manager.nudgeRepaint('sess-n');
    await new Promise((r) => setTimeout(r, 300));
    expect(rows).toEqual([28, 28, 27, 28]);
    manager.kill('sess-n');
  }, 10_000);

  it('two nudges that overlap leave the terminal at its own size', async () => {
    const manager = new PTYManager();
    manager.spawn('sess-o', '/bin/sh', ['-c', 'while :; do sleep 0.05; done'], os.tmpdir());
    manager.resize('sess-o', 45, 28);
    await new Promise((r) => setTimeout(r, 300));
    manager.nudgeRepaint('sess-o');
    await new Promise((r) => setTimeout(r, 50));
    manager.nudgeRepaint('sess-o'); // a second viewer attaches
    await new Promise((r) => setTimeout(r, 400));
    expect(manager.getSize('sess-o')).toEqual({ cols: 45, rows: 28 });
    manager.kill('sess-o');
  }, 10_000);

  it('nudgeRepaint skips the restore when a client resize lands mid-wiggle', async () => {
    const manager = new PTYManager();
    manager.spawn('sess-r', '/bin/sh', ['-c', 'while :; do sleep 0.05; done'], os.tmpdir());
    manager.resize('sess-r', 100, 40);
    await new Promise((r) => setTimeout(r, 100));

    manager.nudgeRepaint('sess-r');
    manager.resize('sess-r', 90, 30); // a viewer's fit arrives before the restore timer
    await new Promise((r) => setTimeout(r, 400));

    // The restore must NOT clobber the client's size back to 100x40.
    expect(manager.getSize('sess-r')).toEqual({ cols: 90, rows: 30 });
    manager.kill('sess-r');
  }, 10_000);

  it('getBufferSize reports 0 for an unknown terminal id', () => {
    const manager = new PTYManager();
    expect(manager.getBufferSize('does-not-exist')).toBe(0);
  });

  it('getBufferSize reflects the live ring\'s retained byte count while the process is alive', async () => {
    const manager = new PTYManager();
    const gotData = new Promise<void>((resolve) => {
      manager.on('data', () => resolve());
    });

    manager.spawn('sess-buf', '/bin/sh', ['-c', 'printf MARKER; while :; do sleep 0.05; done'], os.tmpdir());
    await gotData;
    await new Promise((r) => setTimeout(r, 50)); // let the write land in the buffer

    const size = manager.getBufferSize('sess-buf');
    expect(size).toBeGreaterThan(0);
    expect(size).toBe(Buffer.byteLength(manager.getBuffer('sess-buf'), 'utf8'));

    manager.kill('sess-buf');
    // Reaped on kill/exit — back to the unknown-id default.
    await new Promise((r) => setTimeout(r, 50));
    expect(manager.getBufferSize('sess-buf')).toBe(0);
  }, 10_000);

  it('getBufferSlice / getBufferOffsets are safe defaults for an unknown terminal id', () => {
    const manager = new PTYManager();
    expect(manager.getBufferSlice('does-not-exist')).toEqual({ data: '', startOffset: 0, sizes: [] });
    expect(manager.getBufferOffsets('does-not-exist')).toEqual({ startOffset: 0, totalWritten: 0 });
  });

  it('getBufferSlice / getBufferOffsets expose the live ring\'s offsets', async () => {
    const manager = new PTYManager();
    const gotData = new Promise<void>((resolve) => {
      manager.on('data', () => resolve());
    });

    manager.spawn('sess-off', '/bin/sh', ['-c', 'printf MARKER; while :; do sleep 0.05; done'], os.tmpdir());
    await gotData;
    await new Promise((r) => setTimeout(r, 50));

    const offsets = manager.getBufferOffsets('sess-off');
    expect(offsets.startOffset).toBe(0); // nothing evicted from a fresh 4MB ring
    expect(offsets.totalWritten).toBe(manager.getBufferSize('sess-off'));

    // A complete replay from 0 is byte-identical to getBuffer(): no preamble.
    const slice = manager.getBufferSlice('sess-off');
    expect(slice.startOffset).toBe(0);
    expect(slice.data).toBe(manager.getBuffer('sess-off'));

    manager.kill('sess-off');
  }, 10_000);
  it('envDefaults fill only what no layer sets: the daemon\'s environment, the shared one and the spawn env all win', async () => {
    const saved = process.env.T_DAEMON;
    process.env.T_DAEMON = '0';
    try {
      const manager = new PTYManager();
      manager.setDefaultEnv({ T_SHARED: 'shared', T_CLEARED: '' });
      const chunks: string[] = [];
      manager.on('data', (id: string, data: string) => { if (id === 'sess-defaults') chunks.push(data); });
      const exitPromise = new Promise<void>((resolve) => manager.on('exit', (id: string) => { if (id === 'sess-defaults') resolve(); }));
      manager.spawn('sess-defaults', '/bin/sh', ['-c', 'printf "[$T_DAEMON $T_SHARED $T_SPAWN $T_UNSET ${T_CLEARED:-cleared} ${DISPATCH_BOX_TOKEN:-none}]"'], os.tmpdir(), { T_SPAWN: 'spawn' },
        { T_DAEMON: 'd', T_SHARED: 'd', T_SPAWN: 'd', T_UNSET: 'default', T_CLEARED: 'd', DISPATCH_BOX_TOKEN: 'd' }); // a box secret never passes, whatever names it
      await exitPromise;
      expect(chunks.join('')).toContain('[0 shared spawn default cleared none]');
    } finally {
      if (saved === undefined) delete process.env.T_DAEMON; else process.env.T_DAEMON = saved;
    }
  });

  it("a thread never inherits the daemon's PORT (an agent's dev server must not take Dispatch's port)", async () => {
    const saved = process.env.PORT;
    process.env.PORT = '3456';
    try {
      const manager = new PTYManager();
      const chunks: string[] = [];
      manager.on('data', (_id: string, data: string) => chunks.push(data));
      const exited = new Promise<void>((resolve) => manager.on('exit', () => resolve()));
      manager.spawn('sess-port', '/bin/sh', ['-c', 'printf "PORT=[${PORT:-none}]"'], os.tmpdir());
      await exited;
      expect(chunks.join('')).toContain('PORT=[none]');
    } finally {
      if (saved === undefined) delete process.env.PORT; else process.env.PORT = saved;
    }
  }, 10_000);
  // W1-D (stall watchdog): the time of the last output of a live PTY.
  it('lastOutputAt moves when output arrives', async () => {
    const manager = new PTYManager();
    expect(manager.lastOutputAt('sess-out')).toBeUndefined(); // no PTY
    const chunks: string[] = [];
    manager.on('data', (_id: string, data: string) => chunks.push(data));
    const before = Date.now();
    manager.spawn('sess-out', '/bin/sh', ['-c', 'printf ONE; sleep 0.4; printf TWO; sleep 30'], os.tmpdir());
    const waitFor = async (text: string) => { while (!chunks.join('').includes(text)) await new Promise((r) => setTimeout(r, 10)); };
    await waitFor('ONE');
    const first = manager.lastOutputAt('sess-out')!;
    expect(first).toBeGreaterThanOrEqual(before);
    await waitFor('TWO');
    expect(manager.lastOutputAt('sess-out')!).toBeGreaterThan(first);
    manager.kill('sess-out');
    expect(manager.lastOutputAt('sess-out')).toBeUndefined();
  });
});
