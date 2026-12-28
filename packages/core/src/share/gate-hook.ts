// The PreToolUse COMMAND hook of the share tool gate (security review 2026-12-01, item 1: FAIL CLOSED).
//
// An HTTP hook fails OPEN: when the daemon is down, slow or answers an error, Claude Code runs the tool.
// A CLI Claude thread runs in auto mode or with --dangerously-skip-permissions, and neither knows what a shared
// viewer may do, so this hook is the only barrier between a viewer and this computer. The command hook below:
//  - allows at once, asking nobody, when the thread has no marker file (no viewer turn: turns.ts);
//  - with a marker, asks the daemon (curl, short timeout) and allows ONLY on an explicit 204;
//  - denies on a deny answer, any other status, a timeout, no daemon, or no curl.
//
// How it denies (leak fix 2026-12-01): exit 0 with a PreToolUse deny on stdout,
//   {"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"…"}}
// not exit 2. On exit 2 Claude Code writes "PreToolUse:Read hook error: [<the hook command>]: <stderr>" into the
// tool result, and a shared viewer reads the owner's home path, the terminal id and the daemon's URL. With the
// JSON deny the tool result is only "PreToolUse:Read hook error: <reason>" (checked with Claude Code 2.1.334, both
// forms side by side). A broken JSON on exit 0 would ALLOW, so the reason loses every byte that can break a JSON
// string (control characters, \ and "); and if stdout cannot be written, the hook falls back to exit 2.
// The thread key goes to curl through its config on stdin (`-K -`), never in argv, where ps shows it.
import fs from 'node:fs';
import path from 'node:path';
import { markerPath } from './turns.js';

/** How long the hook waits for the daemon. Then it denies. */
export const GATE_HOOK_TIMEOUT_S = 5;

export const GATE_HOOK_SCRIPT = `#!/bin/sh
# Dispatch share tool gate (packages/core/src/share/gate-hook.ts). Written by the daemon; do not edit.
# Args: <marker file> <gate url> [<why the tool is checked>]. Stdin: the PreToolUse payload.
# Allow: exit 0, no output. Deny: exit 0 with a PreToolUse deny (JSON) on stdout; exit 2 when stdout fails.
marker="$1"
url="$2"
why="$3"
[ -n "$why" ] || why="A shared viewer's turn is active"
[ -e "$marker" ] || exit 0
deny() {
  r=$(printf '%s' "$1" | LC_ALL=C tr -d '\\000-\\037\\042\\134\\177')
  [ -n "$r" ] || r="$why, so this tool is denied."
  printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"%s"}}\\n' "$r" 2>/dev/null || {
    printf '%s\\n' "$1" >&2
    exit 2
  }
  exit 0
}
command -v curl >/dev/null 2>&1 || deny "$why and the check cannot reach Dispatch (no curl), so this tool is denied."
tmp=$(mktemp "\${TMPDIR:-/tmp}/dispatch-gate.XXXXXX") || deny "$why and the check failed, so this tool is denied."
trap 'rm -f "$tmp" "$tmp.out"' EXIT
cat > "$tmp"
code=$( { if [ -n "$DISPATCH_AUTH" ]; then printf 'header = "Authorization: Bearer %s"\\n' "$DISPATCH_AUTH"; fi; } \\
  | curl -sS -m ${GATE_HOOK_TIMEOUT_S} -K - -o "$tmp.out" -w '%{http_code}' -H 'content-type: application/json' --data-binary @"$tmp" "$url" 2>/dev/null )
[ "$code" = "204" ] && exit 0
reason=$(sed -n 's/.*"permissionDecisionReason":"\\([^"]*\\)".*/\\1/p' "$tmp.out" 2>/dev/null)
[ -n "$reason" ] || reason="$why and Dispatch did not allow this tool (answer: \${code:-none}), so it is denied."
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
  // `|| exit 2`: Claude Code RUNS the tool on any exit but 0 or 2 (a non-blocking hook error). A crashed,
  // missing or killed script must still block, so every non-zero exit becomes 2 (fail closed).
  return `/bin/sh ${q(script)} ${q(markerPath(dir, terminalId))} ${q(gateUrl)} || exit 2`;
}

/** The PreToolUse entry of a Claude settings object, for every tool. */
export function gateHookEntry(command: string): { matcher: string; hooks: { type: 'command'; command: string; timeout: number }[] } {
  return { matcher: '*', hooks: [{ type: 'command', command, timeout: GATE_HOOK_TIMEOUT_S + 5 }] };
}

/**
 * The same hook for Dispatch's own rules (providers/types.ts PolicyHook): it always asks the daemon, because its
 * marker is the script itself, and it is as closed as the share gate.
 */
export function policyHookCommand(script: string, policyUrl: string): string {
  return `/bin/sh ${q(script)} ${q(script)} ${q(policyUrl)} ${q('Dispatch checks each tool of this thread')} || exit 2`;
}
