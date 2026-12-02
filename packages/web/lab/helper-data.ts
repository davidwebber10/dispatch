// Sample journal with a helper agent (viewer parity, 2026-12-02): the owner's Agent call, the helper's own
// frames tagged `parent_tool_use_id` (thinking, prose, tool calls and results, its turn end), the
// `system/subagent` lifecycle frames, then the Agent result, the closing prose and the turn footer.
// lab/pointer-owner.html?fixture=helper and lab/pointer-viewer.html?fixture=helper draw the same items;
// add &running=1 for the moment the helper still runs (its last call open, the turn busy).
const P = { parent_tool_use_id: 'toolu_lab_agent', agent_id: 'a-lab' };
const say = (uuid: string, text: string, extra = {}) => ({ type: 'assistant', uuid, ...extra, message: { role: 'assistant', content: [{ type: 'text', text }] } });
const think = (uuid: string, text: string, extra = {}) => ({ type: 'assistant', uuid, ...extra, message: { role: 'assistant', content: [{ type: 'thinking', thinking: text }] } });
const tool = (uuid: string, id: string, name: string, input: unknown, extra = {}) => ({ type: 'assistant', uuid, ...extra, message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
const result = (uuid: string, id: string, text: string, extra = {}) => ({ type: 'user', uuid, ...extra, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text }] } });
const life = (state: string) => ({ type: 'system', subtype: 'subagent', id: 'toolu_lab_agent', parentId: null, harness: 'claude-code', title: 'Probe the storage limits', kind: 'general-purpose', state });

const running: unknown[] = [
  { type: 'user', uuid: 'hu1', message: { role: 'user', content: 'Find out how big a stored object may be on the new storage, and how fast a write is.' } },
  say('ha1', 'I will hand the probe to a helper agent, so the measurements run apart from this thread.'),
  tool('ha2', 'toolu_lab_agent', 'Agent', { description: 'Probe the storage limits', subagent_type: 'general-purpose', prompt: 'Write probe configs and a storage test worker, run them, report the limits.' }),
  life('working'),
  think('hs1', 'I need a scratch folder, then the configs, then the worker.', P),
  say('hs2', 'HELPER PROSE: I start with the configs.', P),
  tool('hs3', 'toolu_lab_s1', 'Read', { file_path: 'infra/storage/limits.md' }, P),
  result('hs4', 'toolu_lab_s1', 'Max object: 5 GiB\nMax key: 1024 bytes', P),
  tool('hs5', 'toolu_lab_s2', 'Read', { file_path: 'infra/storage/wrangler.toml' }, P),
  result('hs6', 'toolu_lab_s2', 'name = "probe"\n[[r2_buckets]]\nbinding = "B"', P),
  tool('hs7', 'toolu_lab_s3', 'Grep', { pattern: 'putObject', path: 'infra' }, P),
  result('hs8', 'toolu_lab_s3', 'infra/storage/put.ts:12', P),
  tool('hs9', 'toolu_lab_s4', 'Edit', { file_path: 'infra/storage/put.ts', old_string: 'const MAX = 1;', new_string: 'const MAX = 5;\nconst KEY = 1024;' }, P),
  result('hs10', 'toolu_lab_s4', 'ok', P),
  say('hs11', 'HELPER PROSE: the configs are in place, now the worker.', P),
  tool('hs12', 'toolu_lab_s5', 'Bash', { command: 'mkdir -p /tmp/probe && cp infra/storage/*.toml /tmp/probe', description: 'Write the probe configs and a small storage test worker into the scratchpad' }, P),
];

const done: unknown[] = running.concat([
  result('hs13', 'toolu_lab_s5', '', P),
  tool('hs14', 'toolu_lab_s6', 'Bash', { command: 'node /tmp/probe/worker.mjs', description: 'Run the storage test worker' }, P),
  result('hs15', 'toolu_lab_s6', 'put 1 MiB: 84 ms\nput 100 MiB: 2.1 s\nput 6 GiB: EntityTooLarge', P),
  say('hs16', 'HELPER REPORT: max object 5 GiB, 1 MiB writes take about 84 ms.', P),
  { type: 'result', subtype: 'success', is_error: false, duration_ms: 132000, num_turns: 9, total_cost_usd: 0.42, ...P },
  life('done'),
  result('hu2', 'toolu_lab_agent', 'Max object 5 GiB; a 1 MiB write takes about 84 ms; 100 MiB about 2.1 s.'),
  say('ha3', 'The storage takes objects up to **5 GiB**. A 1 MiB write takes about 84 ms and a 100 MiB write about 2.1 s. A 6 GiB write fails with `EntityTooLarge`.'),
  { type: 'result', subtype: 'success', is_error: false, duration_ms: 5900, num_turns: 1, total_cost_usd: 1515.68, usage: { input_tokens: 500, output_tokens: 101 } },
]);

const wrap = (payloads: unknown[]) => payloads.map((payload, i) => ({ id: String(2000 + i), seq: 2000 + i, kind: 'event', at: '2026-12-02T10:00:00Z', payload }));

/** The journal items as the relay sends them ({ id: String(seq), seq, payload }). */
export const helperItems = wrap(done);
/** The same thread while the helper's last call still runs. */
export const helperRunningItems = wrap(running);
