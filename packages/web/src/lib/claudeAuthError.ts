/**
 * A result or a line of the CLI that reads like a Claude login failure. Pure (no store, no daemon client), so the
 * share viewer page can use it too (components/tabs/chat/authItems.ts).
 */
export function isClaudeAuthError(text: string): boolean {
  return /authenticat|oauth|not logged in|\/login|invalid api key|\b401\b|unauthorized/i.test(text);
}

/**
 * The daemon's rule for a failed turn (core auth/auth-failure.ts RULES; claudeAuthError.test.ts checks that both
 * agree). Stricter than `isClaudeAuthError`: a 401 or an OAuth word of an MCP server is not the Claude login.
 */
export function isClaudeLoginFailure(text: string): boolean {
  return LOGIN_FAILURE.some((re) => re.test(text));
}

const LOGIN_FAILURE = [
  /token (?:has )?expired|session expired|could not be refreshed|refresh[_ ]token[_ ](?:expired|reused|invalidated|was already used)/i,
  /invalid api key/i,
  /not logged in|not signed in|authentication required|auth_required|login required|no api key found|providerautherror|no credentials/i,
  /authentication_error|failed to authenticate|\b401\b[^\n]{0,40}unauthori[sz]ed|\bunauthori[sz]ed\b|status 401|api error: 401|token has been invalidated/i,
  /please run \/login|run `?(?:claude|codex|grok|opencode)(?: auth)? login/i,
];
