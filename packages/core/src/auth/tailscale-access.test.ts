import { describe, expect, test } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTailscaleAccess, execWith, isTailscaleAddress } from './tailscale-access.js';

const STATUS = JSON.stringify({
  BackendState: 'Running',
  User: { '7': { LoginName: 'Me@Example.com' } },
  Self: { UserID: 7, DNSName: 'mac.tail1234.ts.net.', HostName: 'Mac', TailscaleIPs: ['100.64.0.9', 'fd7a:115c:a1e0::9'] },
});
const whois = (user: number, tags?: string[]) => JSON.stringify({ Node: { User: user, Tags: tags } });

function harness(opts: { whois?: string | Error; status?: string | Error } = {}) {
  let t = 1_000_000;
  const calls: string[][] = [];
  const exec = async (_bin: string, args: string[]) => {
    calls.push(args);
    const r = args[0] === 'status' ? (opts.status ?? STATUS) : (opts.whois ?? whois(7));
    if (r instanceof Error) throw r;
    return r;
  };
  return { ts: createTailscaleAccess({ exec, now: () => t }), calls, advance: (ms: number) => { t += ms; } };
}

describe('isTailscaleAddress', () => {
  test.each([
    ['100.64.0.1', true], ['100.127.255.255', true], ['::ffff:100.100.1.1', true], ['fd7a:115c:a1e0::1', true],
    ['100.128.0.1', false], ['100.63.255.255', false], ['192.168.1.5', false], ['127.0.0.1', false], [undefined, false],
  ])('%s -> %s', (a, want) => expect(isTailscaleAddress(a as string | undefined)).toBe(want));
});

describe('self', () => {
  test('names and ips are lowercase, without trailing dot', async () => {
    const { ts } = harness();
    expect(await ts.self()).toEqual({
      userId: 7, login: 'me@example.com', names: ['mac.tail1234.ts.net', 'mac'], ips: ['100.64.0.9', 'fd7a:115c:a1e0::9'],
    });
  });
  test('null when the CLI is missing', async () => {
    const { ts } = harness({ status: new Error('ENOENT') });
    expect(await ts.self()).toBeNull();
  });
});

describe('MagicDNS label', () => {
  test('the first label of DNSName counts even when the OS host name differs', async () => {
    const status = JSON.stringify({ BackendState: 'Running', Self: { UserID: 7, DNSName: 'owners-laptop.t.ts.net.', HostName: "Owner's Laptop", TailscaleIPs: [] } });
    const me = await harness({ status }).ts.self();
    expect(me?.names).toContain('owners-laptop');
  });
});

describe('concurrency', () => {
  test('simultaneous lookups for one peer run the CLI once', async () => {
    const h = harness();
    await Promise.all([1, 2, 3, 4].map(() => h.ts.isOwnerPeer('100.64.0.2')));
    expect(h.calls.filter((c) => c[0] === 'whois').length).toBe(1);
    expect(h.calls.filter((c) => c[0] === 'status').length).toBe(1);
  });
});

describe('isOwnerPeer', () => {
  test('same user: true', async () => { expect(await harness().ts.isOwnerPeer('100.64.0.2')).toBe(true); });
  test('other user: false', async () => { expect(await harness({ whois: whois(8) }).ts.isOwnerPeer('100.64.0.2')).toBe(false); });
  test('tagged node: false', async () => {
    expect(await harness({ whois: whois(7, ['tag:server']) }).ts.isOwnerPeer('100.64.0.2')).toBe(false);
  });
  test('whois fails: false', async () => { expect(await harness({ whois: new Error('x') }).ts.isOwnerPeer('100.64.0.2')).toBe(false); });
  test('CLI missing: false', async () => { expect(await harness({ status: new Error('x') }).ts.isOwnerPeer('100.64.0.2')).toBe(false); });
  test('a non-tailscale address never runs the CLI', async () => {
    const h = harness();
    expect(await h.ts.isOwnerPeer('192.168.1.5')).toBe(false);
    expect(h.calls).toEqual([]);
  });
  test('allowed results are cached 5 minutes, refused 30 seconds', async () => {
    const ok = harness();
    await ok.ts.isOwnerPeer('100.64.0.2'); await ok.ts.isOwnerPeer('100.64.0.2');
    const n = ok.calls.filter((c) => c[0] === 'whois').length;
    expect(n).toBe(1);
    ok.advance(299_000); await ok.ts.isOwnerPeer('100.64.0.2');
    expect(ok.calls.filter((c) => c[0] === 'whois').length).toBe(1);
    ok.advance(2_000); await ok.ts.isOwnerPeer('100.64.0.2');
    expect(ok.calls.filter((c) => c[0] === 'whois').length).toBe(2);

    const no = harness({ whois: whois(8) });
    await no.ts.isOwnerPeer('100.64.0.2');
    no.advance(29_000); await no.ts.isOwnerPeer('100.64.0.2');
    expect(no.calls.filter((c) => c[0] === 'whois').length).toBe(1);
    no.advance(2_000); await no.ts.isOwnerPeer('100.64.0.2');
    expect(no.calls.filter((c) => c[0] === 'whois').length).toBe(2);
  });
});

describe('the CLI runner', () => {
  test('every run carries TAILSCALE_BE_CLI=1 and a buffer bound above 1 MB, and keeps the peer list for the login', async () => {
    const seen: Array<{ bin: string; args: string[]; env: Record<string, string>; maxBuffer: number }> = [];
    const exec = execWith((bin, args, opts, cb) => { seen.push({ bin, args, env: opts.env, maxBuffer: opts.maxBuffer }); cb(null, args[0] === 'status' ? STATUS : whois(7)); });
    const ts = createTailscaleAccess({ exec });
    expect((await ts.self())?.login).toBe('me@example.com');
    expect(await ts.isOwnerPeer('100.64.0.20')).toBe(true);
    expect(seen.map((c) => c.args)).toEqual([['status', '--json'], ['whois', '--json', '100.64.0.20']]);
    for (const c of seen) {
      expect(c.env.TAILSCALE_BE_CLI).toBe('1');
      expect(c.maxBuffer).toBeGreaterThan(1024 * 1024);
    }
  });
  test('the macOS app binary is tried after a missing `tailscale`, with the same env', async () => {
    const seen: Array<{ bin: string; env: Record<string, string> }> = [];
    const exec = execWith((bin, args, opts, cb) => {
      seen.push({ bin, env: opts.env });
      if (bin === 'tailscale') return cb(new Error('ENOENT'), '');
      cb(null, STATUS);
    });
    expect(await createTailscaleAccess({ exec }).self()).not.toBeNull();
    expect(seen.map((c) => c.bin)).toEqual(['tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale']);
    expect(seen.every((c) => c.env.TAILSCALE_BE_CLI === '1')).toBe(true);
  });
});

describe('security review 1 (finding 2, finding 6)', () => {
  test('a CLI that answers while Tailscale is not Running gives no self and no owner peer', async () => {
    for (const state of ['Stopped', 'NeedsLogin', 'Starting', undefined]) {
      const status = JSON.stringify({ ...JSON.parse(STATUS), BackendState: state });
      const { ts } = harness({ status });
      expect(await ts.self(), String(state)).toBeNull();
      expect(await ts.isOwnerPeer('100.64.0.20'), String(state)).toBe(false);
    }
  });
  test('no User map (login null): self still works, but the login is null', async () => {
    const { ts } = harness({ status: JSON.stringify({ ...JSON.parse(STATUS), User: undefined }) });
    expect((await ts.self())?.login).toBeNull();
  });
  test('a v4-mapped peer address is looked up in its plain form', async () => {
    const { ts, calls } = harness();
    expect(await ts.isOwnerPeer('::ffff:100.64.0.20')).toBe(true);
    expect(calls).toContainEqual(['whois', '--json', '100.64.0.20']);
  });
  test('self is cached 60 s; an account switch shows after that, and the allowed peers of the old account are dropped', async () => {
    let user = 7;
    let t = 0;
    const exec = async (_bin: string, args: string[]) => (args[0] === 'status'
      ? JSON.stringify({ BackendState: 'Running', User: { [user]: { LoginName: `u${user}@example.com` } }, Self: { UserID: user, DNSName: 'mac.t.ts.net.', TailscaleIPs: ['100.64.0.9'] } })
      : whois(7));
    const ts = createTailscaleAccess({ exec, now: () => t });
    expect(await ts.isOwnerPeer('100.64.0.20')).toBe(true); // a node of user 7, cached 5 minutes
    user = 8;
    t += 30_000;
    expect((await ts.self())?.userId).toBe(7); // still the cached account: the limit of the cache
    expect(await ts.isOwnerPeer('100.64.0.20')).toBe(true);
    t += 31_000;
    expect((await ts.self())?.userId).toBe(8);
    expect(await ts.isOwnerPeer('100.64.0.20')).toBe(false); // the peer cache was cleared; whois says user 7
  });
});

describe('whois: a captured shape (masked) and the nodes derived from it', () => {
  const fixture = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../tests/fixtures/tailscale-whois-owner.json'), 'utf-8'));
  const withNode = (node: Record<string, unknown>, profile?: Record<string, unknown>) =>
    JSON.stringify({ ...fixture, Node: { ...fixture.Node, ...node }, ...(profile ? { UserProfile: { ...fixture.UserProfile, ...profile } } : {}) });
  test("the owner's untagged node: allowed", async () => {
    expect(await harness({ whois: JSON.stringify(fixture) }).ts.isOwnerPeer('100.64.0.2')).toBe(true);
  });
  test('a tagged node (Tags set, owned by the tagged-devices user): refused', async () => {
    expect(await harness({ whois: withNode({ Tags: ['tag:server'], User: 123456 }, { ID: 123456, LoginName: 'tagged-devices' }) }).ts.isOwnerPeer('100.64.0.2')).toBe(false);
  });
  test('a tagged node that still names the owner as User: refused by its tags', async () => {
    expect(await harness({ whois: withNode({ Tags: ['tag:server'] }) }).ts.isOwnerPeer('100.64.0.2')).toBe(false);
  });
  test('a node shared in from another tailnet (another user): refused', async () => {
    expect(await harness({ whois: withNode({ User: 99 }, { ID: 99, LoginName: 'friend@other.example' }) }).ts.isOwnerPeer('100.64.0.2')).toBe(false);
  });
});

describe('security review 4, A-4: isTailscaleAddress accepts only real addresses in the Tailscale ranges', () => {
  test.each(['100.64.0.1', '100.127.255.255', '::ffff:100.100.1.2', 'fd7a:115c:a1e0::1', 'fd7a:115c:a1e0:ab12:4843:cd96:6258:b240', 'FD7A:115C:A1E0::9'])('accepts %s', (a) => {
    expect(isTailscaleAddress(a)).toBe(true);
  });
  test.each(['100.064.0.1', '100.64.0.256', '100.64.0', '100.63.255.255', '100.128.0.1', '1100.64.0.1', 'fd7a:115c:a1e0:junk', 'fd7a:115c:a1e0:', 'fd7a:115c::1', 'fd7a:115c:a1e1::1', 'fe80::1', ''])('refuses %s', (a) => {
    expect(isTailscaleAddress(a)).toBe(false);
  });
});
