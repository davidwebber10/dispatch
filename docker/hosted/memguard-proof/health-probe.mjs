// docker/hosted/memguard-proof/health-probe.mjs: calls the box's health route (the one the platform
// calls) four times a second and writes one line for each call: time, milliseconds, result.
//   node health-probe.mjs <url> <token> <out file>       until it gets SIGTERM
//   node health-probe.mjs --summary <out file> [from ms] the figures of the calls (from a time on)
import fs from 'node:fs';

if (process.argv[2] === '--summary') {
  const from = Number(process.argv[4] ?? 0);
  const rows = fs.readFileSync(process.argv[3], 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.t >= from);
  const ms = rows.filter((r) => r.ok).map((r) => r.ms).sort((a, b) => a - b);
  const at = (q) => ms[Math.min(ms.length - 1, Math.floor(ms.length * q))] ?? null;
  console.log(JSON.stringify({ calls: rows.length, failed: rows.filter((r) => !r.ok).length, medianMs: at(0.5), p99Ms: at(0.99), maxMs: ms.at(-1) ?? null }));
  process.exit(0);
}
const [url, token, out] = process.argv.slice(2);
let stop = false;
process.on('SIGTERM', () => { stop = true; });
while (!stop) {
  const t = Date.now();
  let ok = false;
  try { ok = (await fetch(url, { headers: { 'x-dispatch-box-token': token }, signal: AbortSignal.timeout(5000) })).status === 200; } catch { /* a failed call */ }
  fs.appendFileSync(out, JSON.stringify({ t, ms: Date.now() - t, ok }) + '\n');
  await new Promise((r) => setTimeout(r, 250));
}
