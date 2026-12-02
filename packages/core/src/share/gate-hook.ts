// The PreToolUse COMMAND hook of the share tool gate (security review 2026-12-01, item 1: FAIL CLOSED).
//
// An HTTP hook fails OPEN: when the daemon is down, slow or answers an error, Claude Code runs the tool.
// A CLI Claude thread runs with --dangerously-skip-permissions, so this hook is the only barrier between
// a shared viewer and this computer. The command hook below:
//  - allows at once, asking nobody, when the thread has no marker file (no viewer turn: turns.ts);
//  - with a marker, asks the daemon (curl, short timeout) and allows ONLY on an explicit 204;
//  - denies (exit 2, the reason on stderr) on a deny answer, any other status, a timeout, no daemon,
//    or no curl.
// The thread key goes to curl through its config on stdin (`-K -`), never in argv, where ps shows it.
import fs from 'node:fs';
import path from 'node:path';
import { markerPath } from './turns.js';

/** How long the hook waits for the daemon. Then it denies. */
export const GATE_HOOK_TIMEOUT_S = 5;

export const GATE_HOOK_SCRIPT = `#!/bin/sh
# Dispatch share tool gate (packages/core/src/share/gate-hook.ts). Written by the daemon; do not edit.
# Args: <marker file> <gate url>. Stdin: the PreToolUse payload. Exit 0 = allow; exit 2 = deny.
marker="$1"
url="$2"
[ -e "$marker" ] || exit 0
deny() {
  printf '%s\\n' "$1" >&2
  exit 2
}
command -v curl >/dev/null 2>&1 || deny "A shared viewer's turn is active and the share gate cannot reach Dispatch (no curl), so this tool is denied."
tmp=$(mktemp "\${TMPDIR:-/tmp}/dispatch-gate.XXXXXX") || deny "A shared viewer's turn is active and the share gate failed, so this tool is denied."
trap 'rm -f "$tmp" "$tmp.out"' EXIT
cat > "$tmp"
code=$( { if [ -n "$DISPATCH_AUTH" ]; then printf 'header = "Authorization: Bearer %s"\\n' "$DISPATCH_AUTH"; fi; } \\
  | curl -sS -m ${GATE_HOOK_TIMEOUT_S} -K - -o "$tmp.out" -w '%{http_code}' -H 'content-type: application/json' --data-binary @"$tmp" "$url" 2>/dev/null )
[ "$code" = "204" ] && exit 0
reason=$(sed -n 's/.*"permissionDecisionReason":"\\([^"]*\\)".*/\\1/p' "$tmp.out" 2>/dev/null)
[ -n "$reason" ] || reason="A shared viewer's turn is active and Dispatch did not allow this tool (answer: \${code:-none}), so it is denied."
deny "$reason"
`;

/** Write the hook script into the marker folder (mode 0700). Returns its path. */
export function installGateHook(dir: string): string {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, 'gate-hook.sh');
  let same = false;
  try { same = fs.readFileSync(file, 'utf8') === GATE_HOOK_SCRIPT; } catch { /* absent */ }
  if (!same) {
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, GATE_HOOK_SCRIPT, { mode: 0o700 });
    fs.renameSync(tmp, file);
  }
  try { fs.chmodSync(file, 0o700); } catch { /* best effort */ }
  return file;
}

const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** The command line of the hook for one thread. */
export function gateHookCommand(script: string, dir: string, terminalId: string, gateUrl: string): string {
  return `/bin/sh ${q(script)} ${q(markerPath(dir, terminalId))} ${q(gateUrl)}`;
}

/** The PreToolUse entry of a Claude settings object, for every tool. */
export function gateHookEntry(command: string): { matcher: string; hooks: { type: 'command'; command: string; timeout: number }[] } {
  return { matcher: '*', hooks: [{ type: 'command', command, timeout: GATE_HOOK_TIMEOUT_S + 5 }] };
}
