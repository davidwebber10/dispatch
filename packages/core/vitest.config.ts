import os from 'node:os';
import { defineConfig } from 'vitest/config';

// Half the cores, 1.5 GB of heap per worker: see packages/web/vitest.config.ts.
const maxWorkers = Math.max(1, Math.floor((os.availableParallelism?.() ?? os.cpus().length) / 2));

export default defineConfig({
  test: {
    root: '.',
    pool: 'forks',
    // Top level, so `--maxWorkers` on the CLI still overrides it (poolOptions.forks.maxForks would win over the CLI).
    // minWorkers is needed too: vitest 2.1.9 defaults the minimum to the core count, which then exceeds this cap.
    maxWorkers,
    minWorkers: 1,
    poolOptions: { forks: { execArgv: ['--max-old-space-size=1536'] } },
    include: ['tests/**/*.test.ts', 'src/**/*.test.ts'],
    // Fake HOME + stub agent CLIs for every test file, so the suite never writes into the
    // real home folder (~/.dispatch, ~/.claude.json). Guarded by tests/harness/isolated-home.test.ts.
    globalSetup: ['./tests/harness/isolated-home.global.ts'],
    // A server that a test starts with no host listens on 127.0.0.1, not on every address, so a request to
    // 127.0.0.1:<port> cannot reach another program that holds 127.0.0.1 on the same port (the random
    // 404/501/"socket hang up" failures). Guarded by tests/harness/loopback-listen.test.ts.
    setupFiles: ['./tests/harness/isolated-home.ts', './tests/harness/loopback-listen.ts'],
    // Vitest defaults to 5s. These suites do real work — sqlite files, spawned processes,
    // supertest servers — and with 130 files across every core the slowest occasionally
    // crossed that line, failing a DIFFERENT test on each run at ~5003ms. The tests were
    // never wrong; the budget was too tight for a contended machine.
    testTimeout: 20_000,
    hookTimeout: 20_000,
  },
});
