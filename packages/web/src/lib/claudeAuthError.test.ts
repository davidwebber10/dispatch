import { describe, it, expect } from 'vitest';
import { isClaudeAuthError, isClaudeLoginFailure } from './claudeAuthError';
import { detectAuthFailure } from '../../../core/src/auth/auth-failure';

// The card that stands for a missing auth_required event must judge the error as the daemon does.
describe('isClaudeLoginFailure says what the daemon says (core auth/auth-failure.ts)', () => {
  it.each([
    ['Invalid API key · Please run /login', true],
    ['Not logged in · Please run /login', true],
    ['OAuth token has expired', true],
    ['Failed to authenticate: OAuth session expired and could not be refreshed', true],
    ['API Error: 401 {"type":"error","error":{"type":"authentication_error"}}', true],
    ['refresh_token_invalidated', true],
    ['No API key found', true],
    ['unexpected status 401 Unauthorized', true],
    ['Your access token has been invalidated', true],
    ['run `claude auth login`', true],
    ['Error: MCP server jira returned 401', false],
    ['The oauth callback at /login timed out', false],
    ['authenticator app is not installed', false],
    ['the process exited (1)', false],
    ['', false],
  ])('%s: %s', (text, expected) => {
    expect(detectAuthFailure(text, 'claude') !== null).toBe(expected);
    expect(isClaudeLoginFailure(text)).toBe(expected);
  });

  it('the wider rule of the other callers did not change', () => {
    expect(isClaudeAuthError('Error: MCP server jira returned 401')).toBe(true);
  });
});
