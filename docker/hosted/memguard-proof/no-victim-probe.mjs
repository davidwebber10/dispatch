// docker/hosted/memguard-proof/no-victim-probe.mjs: what the guard's helper costs while the memory is
// short and there is nothing it can stop. Runs in a container of its own with a small memory limit
// (run-proof.sh, section O). The memory is filled through /dev/shm: memory that no process holds, so
// no victim exists. 150 small processes make a scan of /proc as long as on a busy box.
import fs from 'node:fs';
import { fork, spawn } from 'node:child_process';

const MiB = 1024 * 1024;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const limitMb = Math.round(Number(fs.readFileSync('/sys/fs/cgroup/memory.max', 'utf8')) / MiB);
if (!(limitMb > 0 && limitMb <= 2048)) { console.error('no small memory limit: refusing to fill the memory'); process.exit(2); }
const usedMb = () => {
  const stat = fs.readFileSync('/sys/fs/cgroup/memory.stat', 'utf8');
  const g = (k) => Number(new RegExp(`^${k} (\\d+)$`, 'm').exec(stat)?.[1] ?? 0);
  return Math.round((Number(fs.readFileSync('/sys/fs/cgroup/memory.current', 'utf8')) - g('inactive_file') - g('active_file') - g('slab_reclaimable')) / MiB);
};
const ticks = (pid) => { const s = fs.readFileSync(`/proc/${pid}/stat`, 'utf8'); const f = s.slice(s.lastIndexOf(')') + 2).split(' '); return Number(f[11]) + Number(f[12]); };
// Processor time of the helper over `seconds`, as a share of one processor (a tick is 10 ms).
const cost = async (pid, seconds) => { const a = ticks(pid); await sleep(seconds * 1000); return Math.round(((ticks(pid) - a) / seconds) * 10) / 10; };

const sleepers = Array.from({ length: 150 }, () => spawn('sleep', ['600'], { stdio: 'ignore' }));
const events = [];
const helper = fork('/app/packages/core/dist/os/memory-guard-helper.js', [String(limitMb), '85'], { env: {}, execArgv: ['--max-old-space-size=32'], stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
helper.on('message', (m) => events.push(m));
helper.send({ type: 'roots', pids: [] });
await sleep(1500);
const idleMb = usedMb();
const idlePercent = await cost(helper.pid, 5);
const block = Buffer.alloc(8 * MiB, 1);
const fd = fs.openSync('/dev/shm/fill', 'w');
while (usedMb() < limitMb * 0.88) fs.writeSync(fd, block);
fs.closeSync(fd);
await sleep(500);
const shortMb = usedMb();
const shortPercent = await cost(helper.pid, 10);
console.log(JSON.stringify({
  limitMb, processes: sleepers.length + 2, idleMb, idlePercent, shortMb, shortPercent,
  kills: events.filter((e) => e.type === 'kill').length, noVictim: events.filter((e) => e.type === 'no_victim').length,
}));
helper.kill('SIGKILL');
for (const s of sleepers) s.kill('SIGKILL');
process.exit(0);
