/**
 * The permission flags of every Claude Code process Dispatch starts for a person or an agent, from ONE
 * approvals value (os/approvals.ts). The CLI view, a resume, a branch and an automation run all read this.
 *
 *   smart  `--permission-mode auto`: Claude Code's auto mode. Its classifier lets routine work run, blocks
 *          what it judges unsafe, and asks where a rule says so. The default (approvalsForThread).
 *   ask    `--permission-mode default`: Claude Code asks before each gated tool.
 *   auto   `--dangerously-skip-permissions`: every tool runs. Only when the person chose it.
 *
 * A Claude Code older than 2.1.111 has no auto mode without an extra flag (or none at all: `auto` is then an
 * invalid argument and the process exits). There `smart` starts in `default`: the person is asked instead.
 * It never falls back to skipping. A model with no auto mode, or a policy that turns it off, is the CLI's own
 * case: it starts in `default` by itself and says so in its status frame (structured/manager.ts observeSmart).
 */
import type { Approvals } from '../os/approvals.js';
import { ROLE_DISPATCH_TOOLS_ALLOWED } from '../roles/role-policy.js';
import { claudeAutoModeSupported } from './claude-prompt-file.js';

export function claudePermissionArgs(approvals: Approvals = 'smart'): string[] {
  if (approvals === 'auto') return ['--dangerously-skip-permissions'];
  return ['--permission-mode', approvals === 'smart' ? claudeAutoMode() : 'default'];
}

/** The `--permission-mode` value of a `smart` thread on the installed Claude Code. */
export function claudeAutoMode(): 'auto' | 'default' {
  return claudeAutoModeSupported() ? 'auto' : 'default';
}

/**
 * Allow rules for Dispatch's own MCP server (an allow rule resolves before the classifier). They are the
 * person's own app: a thread that reads the thread list or reports its status must not wait for a judgement or
 * a prompt. A coordinator's work IS these tools, so it gets all of them. Any other thread gets the ones that
 * read or report; a tool that starts, steers or archives another thread goes to the classifier.
 */
export function dispatchToolAllowRules(config: { role?: unknown }): string[] {
  if (config.role === 'coordinator') return ['mcp__dispatch__*'];
  return [...ROLE_DISPATCH_TOOLS_ALLOWED].map((t) => `mcp__dispatch__${t}`);
}
