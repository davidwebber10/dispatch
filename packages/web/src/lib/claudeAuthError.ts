/**
 * A result or a line of the CLI that reads like a Claude login failure. Pure (no store, no daemon client), so the
 * share viewer page can use it too (components/tabs/chat/authItems.ts).
 */
export function isClaudeAuthError(text: string): boolean {
  return /authenticat|oauth|not logged in|\/login|invalid api key|\b401\b|unauthorized/i.test(text);
}
