import { describe, expect, test } from 'vitest';
import { callbackAddress, hostOf, looksLikeAddress, signInSite } from './signInSite';

describe('signInSite', () => {
  test.each([
    ['https://oidc.us-east-1.amazonaws.com/authorize?x=1', 'AWS'],
    ['https://device.sso.us-east-1.amazonaws.com/?user_code=ABCD', 'AWS'],
    ['https://d-1234567890.awsapps.com/start', 'AWS'],
    ['https://github.com/login/device', 'GitHub'],
    ['https://claude.ai/oauth/authorize', 'Claude'],
    ['https://auth.openai.com/oauth/authorize', 'OpenAI'],
    ['https://accounts.google.com/o/oauth2/auth', 'Google'],
  ])('%s is %s', (url, name) => expect(signInSite(url)).toBe(name));

  // A page that anyone can put under a company's domain must never carry the company's name.
  test.each([
    'https://evil.s3.amazonaws.com/oauth/login',
    'https://abc.execute-api.us-east-1.amazonaws.com/login',
    'https://sites.google.com/view/login',
    'https://oidc.us-east-1.amazonaws.com.evil.example/authorize',
    'https://github.com@evil.example/login',
    'https://github.com.evil.example/login',
    'http://github.com/login',
    'https://github.com:8443/login',
    'https://id.example.com/oauth/authorize',
    'not a url',
  ])('%s has no name', (url) => expect(signInSite(url)).toBeNull());
});

test('hostOf shows the real host, without user info', () => {
  expect(hostOf('https://github.com@evil.example/login')).toBe('evil.example');
  expect(hostOf('https://id.example.com:8443/x')).toBe('id.example.com:8443');
  expect(hostOf('nonsense')).toBe('nonsense');
});

describe('callbackAddress', () => {
  test('takes a loopback address and adds the scheme that Safari leaves out', () => {
    expect(callbackAddress(' localhost:39461/oauth/callback?code=x ')).toBe('http://localhost:39461/oauth/callback?code=x');
    expect(callbackAddress('http://127.0.0.1:1/cb')).toBe('http://127.0.0.1:1/cb');
    expect(callbackAddress('http://[::1]:1/cb')).toBe('http://[::1]:1/cb');
  });
  test.each(['', 'https://example.com/start', 'example.com/start', 'my password', 'file://localhost/etc/hosts', 'https://localhost.evil.example/cb', 'https://id.example.com/authorize?redirect_uri=http://localhost:1/cb'])(
    'refuses %j', (raw) => expect(callbackAddress(raw)).toBeNull());
});

test('looksLikeAddress tells a web address from other clipboard text', () => {
  for (const t of ['https://example.com/start', 'example.com/start', ' d-1.awsapps.com/ ']) expect(looksLikeAddress(t)).toBe(true);
  for (const t of ['hunter2', 'my.pass.word', 'a note / with words', 'P4ss!word/x', '']) expect(looksLikeAddress(t)).toBe(false);
});
