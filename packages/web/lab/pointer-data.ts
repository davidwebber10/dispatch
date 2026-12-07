// Sample journal for the pointer lab (share pointer precision, 2026-12-01): the same journal items
// feed the owner page (lab/pointer-owner.tsx, folded the way the owner's chat folds them) and the
// viewer page (lab/pointer-viewer.tsx, PrettyView), so the two pages draw the same transcript.
import type { PresencePeer } from '../src/share/presence';

const say = (uuid: string, text: string) => ({ type: 'assistant', uuid, message: { role: 'assistant', content: [{ type: 'text', text }] } });
const ask = (uuid: string, text: string) => ({ type: 'user', uuid, message: { role: 'user', content: text } });
const tool = (uuid: string, id: string, name: string, input: unknown) => ({ type: 'assistant', uuid, message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
const result = (uuid: string, id: string, text: string) => ({ type: 'user', uuid, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text }] } });

const testOutput = [
  ' RUN  v2.1.9 /repo/packages/tax',
  ' ✓ src/tax/round.test.ts (12 tests) 41ms',
  ' ✓ src/tax/quebec.test.ts (4 tests) 18ms',
  ' ✓ src/tax/ontario.test.ts (6 tests) 22ms',
  '',
  ' Test Files  3 passed (3)',
  '      Tests  22 passed (22)',
  '   Duration  1.31s',
].join('\n');

const payloads: unknown[] = [
  ask('u1', 'The Canadian orders round tax per line. Find where that happens and tell me what a three-line order looks like.'),
  say('a2', 'It happens in `src/tax/round.ts`: `roundLine()` rounds each line to 2 places before the sum. Canada wants the rounding on the order total, so a 3-line order can be off by a cent.\n\nHere is the current code:\n\n```ts\nexport function roundLine(amount: number, rate: number): number {\n  return Math.round(amount * rate * 100) / 100;\n}\n```\n\nI will move the rounding to `orderTax()` and keep the line values exact until the end.'),
  tool('a3', 'toolu_lab_1', 'Bash', { command: 'npm test -- tax', description: 'Run the tax tests' }),
  result('u4', 'toolu_lab_1', testOutput),
  { ...ask('u5', '[Shared viewer Jason Detamore] Can you also check the Quebec QST case? It has two taxes on one line.'), meta: { source: 'viewer', viewerName: 'Jason Detamore' } },
  say('a6', 'Yes. QST stacks on GST, so both must round on the total too. A three-line Quebec order shows the gap best:\n\n1. Line one: 19.99 with GST 5% and QST 9.975%.\n2. Line two: 4.49 with the same two taxes.\n3. Line three: 0.99, where the per-line rounding loses the most.\n\nI will add a test for this order and run the suite again.'),
  tool('a7', 'toolu_lab_2', 'Read', { file_path: 'src/tax/quebec.ts' }),
  result('u8', 'toolu_lab_2', 'export const QST = 0.09975;\nexport const GST = 0.05;\nexport function quebecTax(lines: number[]) {\n  return lines.map((l) => roundLine(l, GST) + roundLine(l, QST));\n}'),
  say('a9', 'The Quebec path calls `roundLine()` twice per line, once for each tax. After the change it sums the exact amounts and rounds once per tax on the total. The new test expects 3.84 GST and 7.65 QST for the order above, where the old code gives 3.83 and 7.66.\n\nNothing else calls `roundLine()`, so the change stays inside the tax package.'),
  ask('u10', 'Good. Ship it after the tests pass.'),
  say('a11', 'Done. All 23 tax tests pass, including the new Quebec order. The change is in `src/tax/round.ts` and `src/tax/quebec.ts`.'),
];

import { helperItems, helperRunningItems } from './helper-data';

const params = new URLSearchParams(typeof location === 'undefined' ? '' : location.search);
/** ?fixture=helper: the thread with a helper agent (lab/helper-data.ts); &running=1 while it runs. */
export const labRunning = params.get('fixture') === 'helper' && params.get('running') === '1';

/**
 * ?state=compacting | retry | question (one renderer, 2026-12-02): the thread state both pages draw through
 * ChatBody. `question` adds a waiting AskUserQuestion to the journal; the others are busy turns.
 */
const labState = params.get('state');
export const labThread = {
  compacting: labState === 'compacting',
  retry: labState === 'retry' ? { attempt: 3, max: 10, status: 529 } : null,
  signedOut: false,
  question: labState === 'question',
};
export const labBusy = labRunning || labState === 'compacting' || labState === 'retry' || labState === 'question';
const questionPayload = { type: 'assistant', uuid: 'lab-q', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_lab_q', name: 'AskUserQuestion', input: { questions: [{ question: 'Round each line, or the total?', header: 'Rounding', options: [{ label: 'Each line', description: 'What the CRA guide shows' }, { label: 'The total' }] }] } }] } };

/** The journal items as the relay sends them ({ id: String(seq), seq, payload }). */
export const shareItems = params.get('fixture') === 'helper'
  ? (labRunning ? helperRunningItems : helperItems)
  : [...payloads, ...(labState === 'question' ? [questionPayload] : [])].map((payload, i) => ({ id: String(1000 + i), seq: 1000 + i, kind: 'event', at: '2026-12-01T10:00:00Z', payload }));

export type LabApi = {
  container: () => HTMLElement | null;
  setPeers: (peers: PresencePeer[]) => void;
  anchorAt: (x: number, y: number) => unknown;
  showMouse: (x: number, y: number) => void;
};

/** A dot where the sending person's real mouse is (a headless screenshot draws no cursor). */
export function showMouse(x: number, y: number) {
  let dot = document.getElementById('lab-mouse');
  if (!dot) {
    dot = document.createElement('div');
    dot.id = 'lab-mouse';
    dot.style.cssText = 'position:fixed;width:14px;height:14px;margin:-7px 0 0 -7px;border-radius:var(--radius-pill);border:2px solid var(--color-on-media);background:var(--color-status-red);box-shadow:0 0 0 1px var(--color-shadow);pointer-events:none;z-index:var(--z-toast)';
    document.body.appendChild(dot);
  }
  dot.style.left = `${x}px`;
  dot.style.top = `${y}px`;
}
