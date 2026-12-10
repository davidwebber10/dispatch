import { createHash } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import { signInPage, signInPageCsp } from './signin-page.js';

const inlineScript = (html: string) => /<script>([\s\S]*?)<\/script>/.exec(html)![1];

describe('signInPageCsp', () => {
  test.each(['', '/dispatch', '/a"b</script>'])('allows exactly the page script for base %j', (base) => {
    const hash = createHash('sha256').update(inlineScript(signInPage(base))).digest('base64');
    const csp = signInPageCsp(base);
    expect(csp).toContain(`script-src 'sha256-${hash}'`);
  });

  test('allows nothing else: no other scripts, no framing, connections to itself only', () => {
    const csp = signInPageCsp('');
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("connect-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toMatch(/unsafe-inline'[^;]*;?\s*script/);
    expect(csp.match(/script-src[^;]*/)![0]).not.toContain("'self'");
  });
});

describe('the first code (security review 2: the sign-in page after the update)', () => {
  test('says how to get a code on the computer itself, with the daemon port and base path', () => {
    const html = signInPage('', 3456);
    expect(html).toContain('No device signed in yet? On the computer that runs Dispatch, open <code>http://localhost:3456</code>, then <b>Settings → Devices &amp; access</b>, and select <b>Make a code</b>.');
    expect(signInPage('/dispatch', 4000)).toContain('<code>http://localhost:4000/dispatch</code>');
  });
  test('keeps the existing lines, names no Tailscale and no update, and the script hash does not depend on the port', () => {
    const html = signInPage('', 3456);
    expect(html).toContain('On a device that is already signed in:');
    expect(html).toContain('run <code>dispatch access</code> on the computer that runs Dispatch.');
    expect(html).not.toMatch(/tailscale|update/i);
    expect(inlineScript(html)).toBe(inlineScript(signInPage('')));
  });
  test('escapes the base path, and leaves the line out with no port', () => {
    expect(signInPage('/a"b<', 3456)).toContain('http://localhost:3456/a&#34;b&#60;');
    expect(signInPage('')).not.toContain('No device signed in yet');
  });
});
