#!/usr/bin/perl
# docker/hosted/claude-shell.pl: the shell of the Bash commands of a Claude Code thread on a hosted box.
# Installed as /usr/local/libexec/dispatch-claude-shell/bash (Claude Code takes CLAUDE_CODE_SHELL only
# when the name is bash or zsh); the daemon points CLAUDE_CODE_SHELL at it
# (packages/core/src/sessions/thread-spawner.ts, hostedClaudeShell).
#
# The Claude Code process holds its thread's key in DISPATCH_AUTH and, on the company model, in
# ANTHROPIC_AUTH_TOKEN. It needs both itself (MCP and hook headers, the model relay). A Bash command
# does not: this replaces itself with the real bash without them, so `env`, `printenv` and the
# environment block of every command have no key. The Dispatch commands of a Bash command read the key
# file that DISPATCH_AUTH_FILE names. Hooks and MCP servers do not start through this shell.
#
# Perl (perl-base, part of the base system) and not a shell script: a shell rebuilds the environment
# from its own variables. dash drops every name that is not an identifier (`my.var`) and every exported
# bash function; bash runs the BASH_ENV file once more. This changes nothing but the two variables.
delete @ENV{qw(DISPATCH_AUTH ANTHROPIC_AUTH_TOKEN)};
exec { '/bin/bash' } '/bin/bash', @ARGV or die "dispatch-claude-shell: /bin/bash: $!\n";
