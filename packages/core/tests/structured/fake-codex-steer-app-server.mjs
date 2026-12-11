// packages/core/tests/structured/fake-codex-steer-app-server.mjs
// A stand-in for `codex app-server` that keeps the state of each thread's turn, for the race between a
// message and the end of a turn. The answers are the ones codex-cli 0.174.0 gave in a live probe (2026-12-10):
//   turn/steer, no turn runs        -> error -32600 "no active turn to steer"
//   turn/steer, another turn runs   -> error -32600 "expected active turn id `A` but found `B`"
//   turn/start, a turn runs         -> the text joins that turn, the answer names that turn, no turn/started
//   order of notifications          -> the old turn's turn/completed always comes before the new turn/started
// A turn whose text has "hold" runs until something ends it. Any other turn ends at once.
// CODEX_FAKE_LOG: each request, and each text that reached the model ({ reached, turn }), as JSON lines.
// CODEX_FAKE_STEER: what the FIRST turn/steer meets:
//   over       the turn ended, and the client has not been told yet: its turn/completed comes after the refusal
//   over-told  the turn ended, and its turn/completed is in the same write as the refusal, before it
//   replaced   the turn ended and another one runs; the client is told after the refusal
//   compacting like replaced, but the turn that runs is a compaction: it takes no turn/start either
//   other      a refusal of another kind ("cannot steer a compact turn"), and the turn runs on
//   exit       the app-server dies with no answer
// CODEX_FAKE_END: the status of a turn that ends that way: completed (default) or usage-limit.
// CODEX_FAKE_LATE_STOP=1: a turn/interrupt ends the turn, and its turn/completed waits for the next request.
// CODEX_FAKE_REFUSE_MODEL=<id>: turn/start refuses that model.
import readline from 'node:readline';
import fs from 'node:fs';

const out = (msgs) => process.stdout.write(msgs.map((m) => JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n').join(''));
const log = (o) => { if (process.env.CODEX_FAKE_LOG) fs.appendFileSync(process.env.CODEX_FAKE_LOG, JSON.stringify(o) + '\n'); };
const textOf = (input) => (input ?? []).filter((i) => i.type === 'text').map((i) => i.text).join('');

const threads = new Map(); // id -> { active, untold: notifications the client has not been sent yet }
let turns = 0;
let steerMode = process.env.CODEX_FAKE_STEER;

const turnOf = (id, status, error = null) => ({ id, items: [], itemsView: 'notLoaded', status, error });
const started = (threadId, id) => ({ method: 'turn/started', params: { threadId, turn: turnOf(id, 'inProgress') } });
// A list: a usage limit comes as an `error` notification and then the failed turn (as in codex-translate.test.ts).
const LIMIT = { message: "You've hit your usage limit. Try again in 2 hours 5 minutes.", codexErrorInfo: 'usageLimitExceeded', additionalDetails: null };
const ended = (threadId, id, status) => status === 'usage-limit'
  ? [{ method: 'error', params: { threadId, turnId: id, willRetry: false, error: LIMIT } }, { method: 'turn/completed', params: { threadId, turn: turnOf(id, 'failed', LIMIT) } }]
  : [{ method: 'turn/completed', params: { threadId, turn: turnOf(id, status) } }];
const endStatus = () => process.env.CODEX_FAKE_END ?? 'completed';
const reply = (threadId, turnId) => ({ method: 'item/completed', params: { threadId, turnId, item: { type: 'agentMessage', id: `msg-${turnId}`, text: `done ${turnId}`, phase: 'final_answer', memoryCitation: null } } });

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let msg; try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === undefined || !msg.method) return;
  const p = msg.params ?? {};
  const ok = (result) => ({ id: msg.id, result });
  const refuse = (message) => ({ id: msg.id, error: { code: -32600, message } });
  log({ method: msg.method, params: p });
  if (msg.method === 'initialize') { out([ok({ userAgent: 'fake' })]); return; }
  if (msg.method === 'thread/start' || msg.method === 'thread/resume') {
    const id = p.threadId ?? `thread-steer-${threads.size + 1}`;
    threads.set(id, { active: null, untold: [] });
    out([ok({ thread: { id, turns: [] }, model: p.model ?? 'gpt-fake', serviceTier: null })]);
    return;
  }
  const t = threads.get(p.threadId);
  if (!t) { out([ok({})]); return; }
  const told = () => t.untold.splice(0);

  if (msg.method === 'turn/start') {
    if (process.env.CODEX_FAKE_REFUSE_MODEL && p.model === process.env.CODEX_FAKE_REFUSE_MODEL) { out([...told(), refuse(`unknown model: ${p.model}`)]); return; }
    if (t.compacting) { out([...told(), { id: msg.id, error: { code: -32603, message: 'failed to submit turn input: ActiveTurnNotSteerable { turn_kind: Compact }' } }]); return; }
    const text = textOf(p.input);
    const joined = t.active;
    const id = joined ?? `turn-${++turns}`;
    t.active = id;
    log({ reached: text, turn: id });
    const msgs = [...told(), ok({ turn: turnOf(id, 'inProgress') }), ...(joined ? [] : [started(p.threadId, id)])];
    if (!text.includes('hold')) { t.active = null; msgs.push(reply(p.threadId, id), ...ended(p.threadId, id, 'completed')); }
    out(msgs);
    return;
  }
  if (msg.method === 'turn/steer') {
    const mode = steerMode; steerMode = undefined;
    if (mode === 'exit') process.exit(1);
    if (mode === 'other') { out([refuse('cannot steer a compact turn')]); return; }
    const old = t.active;
    let before = [];
    if (mode === 'over') { t.active = null; t.untold.push(...ended(p.threadId, old, endStatus())); }
    if (mode === 'over-told') { t.active = null; before = ended(p.threadId, old, endStatus()); }
    if (mode === 'compacting') t.compacting = true;
    if (mode === 'replaced' || mode === 'compacting') { t.active = `turn-${++turns}`; t.untold.push(...ended(p.threadId, old, endStatus()), started(p.threadId, t.active)); }
    if (!t.active) { out([...before, refuse('no active turn to steer')]); return; }
    if (t.active !== p.expectedTurnId) { out([refuse(`expected active turn id \`${p.expectedTurnId}\` but found \`${t.active}\``)]); return; }
    if (t.compacting) { out([refuse('cannot steer a compact turn')]); return; }
    const id = t.active;
    log({ reached: textOf(p.input), turn: id });
    const msgs = [ok({ turnId: id })];
    if (!textOf(p.input).includes('hold')) { t.active = null; msgs.push(reply(p.threadId, id), ...ended(p.threadId, id, 'completed')); }
    out(msgs);
    return;
  }
  if (msg.method === 'turn/interrupt') {
    if (t.active !== p.turnId) { out([refuse('no active turn to interrupt')]); return; }
    t.active = null;
    const end = ended(p.threadId, p.turnId, 'interrupted');
    if (process.env.CODEX_FAKE_LATE_STOP) { t.untold.push(...end); out([ok({})]); } else out([ok({}), ...end]);
    return;
  }
  out([ok({})]);
});
