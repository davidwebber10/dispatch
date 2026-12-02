#!/usr/bin/env node
// The operator stop for the HOSTED relay (Fable review item 12): end one room, ban or unban an install, read
// today's budget. No UI. One phishing room must not get the whole domain blocked by browsers.
//
// Setup, once per hosted Worker (the secret goes on the Worker with wrangler, never in git):
//   npx wrangler secret put OPERATOR_SECRET --config wrangler.hosted.jsonc
//
// Use (the secret comes from the environment, never argv, so `ps` does not show it):
//   export LOOKWITH_URL=https://staging.lookwith.me      # default https://lookwith.me
//   read -s LOOKWITH_OPERATOR_SECRET && export LOOKWITH_OPERATOR_SECRET
//   node scripts/operator.mjs status
//   node scripts/operator.mjs end <shareId>              # end the room (viewers see that the relay stopped it)
//   node scripts/operator.mjs end <shareId> --ban        # and ban the install that made it (ends its other rooms)
//   node scripts/operator.mjs ban <installId>            # ban an install: its rooms end, its creates get 403
//   node scripts/operator.mjs unban <installId>
//   node scripts/operator.mjs ban-day <YYYY-MM-DD>       # ban every install that registered that UTC day (a wave)
//   node scripts/operator.mjs unban-day <YYYY-MM-DD>
//
// `status` lists the installs that cost the most today (topInstalls) with the day each one registered.
//
// The share id is the part of the viewer link after the domain: https://lookwith.me/<shareId>.
const USAGE = 'usage: node scripts/operator.mjs status | end <shareId> [--ban] | ban <installId> | unban <installId> | ban-day <YYYY-MM-DD> | unban-day <YYYY-MM-DD>';

const base = (process.env.LOOKWITH_URL || 'https://lookwith.me').replace(/\/+$/, '');
const secret = process.env.LOOKWITH_OPERATOR_SECRET || '';
const [cmd, arg, flag] = process.argv.slice(2);

function fail(msg) { console.error(msg); process.exit(1); }

if (!cmd) fail(USAGE);
if (secret.length < 32) fail('Set LOOKWITH_OPERATOR_SECRET (the OPERATOR_SECRET of the Worker, 32+ characters).');

async function call(method, path, body) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { authorization: `Bearer ${secret}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
    redirect: 'error',
  });
  const text = await res.text();
  // A wrong secret, or a relay that is not hosted, answers 404 (the route does not exist for anyone else).
  if (res.status === 404) fail(`404 from ${base}: wrong OPERATOR_SECRET, or the relay is not in hosted mode.`);
  if (!res.ok) fail(`${res.status} from ${base}: ${text}`);
  return text ? JSON.parse(text) : {};
}

let out;
if (cmd === 'status') out = await call('GET', '/api/operator/status');
else if (cmd === 'end' && /^[a-z2-7]{12}$/.test(arg ?? '')) out = await call('POST', '/api/operator/end', { shareId: arg, ban: flag === '--ban' });
else if (cmd === 'ban' && arg) out = await call('POST', '/api/operator/ban', { installId: arg });
else if (cmd === 'unban' && arg) out = await call('POST', '/api/operator/unban', { installId: arg });
else if ((cmd === 'ban-day' || cmd === 'unban-day') && /^\d{4}-\d{2}-\d{2}$/.test(arg ?? '')) out = await call('POST', `/api/operator/${cmd}`, { day: arg });
else fail(USAGE);
console.log(JSON.stringify(out, null, 2));
