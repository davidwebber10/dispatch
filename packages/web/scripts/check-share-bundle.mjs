// The share viewer bundle (dist-share) talks to the lookwith relay only: `/api/shares/…`. It must hold
// no daemon client and no other `/api/` route (viewer parity, 2026-12-01: the page draws the owner's
// transcript components, with their store modules swapped for src/share/viewerShims). Run after
// `vite build --config vite.share.config.ts`; exits 1 and names each route when one is found.
import fs from 'node:fs';
import path from 'node:path';

const dir = path.resolve(import.meta.dirname, '..', process.argv[2] ?? 'dist-share', 'assets');
const ALLOWED = /^\/api\/shares\//;
const bad = new Map();
for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.js'))) {
  const src = fs.readFileSync(path.join(dir, f), 'utf8');
  for (const m of src.matchAll(/\/api\/[A-Za-z0-9_${}./-]*/g)) {
    if (ALLOWED.test(m[0])) continue;
    bad.set(m[0], f);
  }
}
if (bad.size) {
  console.error(`check-share-bundle: the viewer bundle names ${bad.size} daemon route(s):`);
  for (const [route, file] of bad) console.error(`  ${route}  (${file})`);
  process.exit(1);
}
console.log('check-share-bundle: no daemon route in the viewer bundle');
