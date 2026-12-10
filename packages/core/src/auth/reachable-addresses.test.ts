import { describe, expect, test } from 'vitest';
import { pickReachable } from './reachable-addresses.js';

type Iface = { address: string; family: string | number; internal: boolean };
const v4 = (address: string, internal = false): Iface => ({ address, family: 'IPv4', internal });
const ifaces = (o: Record<string, Iface[]>) => o as never;

describe('pickReachable', () => {
  test('a Tailscale IP that is on an interface (Tailscale is up) is offered, and so is the Wi-Fi IP', () => {
    const r = pickReachable({
      tsIps: ['100.96.27.65', 'fd7a:115c:a1e0::1'], wsl: false,
      ifaces: ifaces({ lo0: [v4('127.0.0.1', true)], en0: [v4('192.168.4.60')], utun4: [v4('100.96.27.65')] }),
    });
    expect(r).toEqual({ tailscale: ['100.96.27.65'], lan: ['192.168.4.60'], tailscaleHttps: [], tailscaleFunnel: [], tailscaleTcpForward: [], tailscaleServeClash: [] });
  });
  test('Tailscale installed but down: its IP is not on any interface, so it is not offered', () => {
    const r = pickReachable({ tsIps: ['100.96.27.65'], wsl: false, ifaces: ifaces({ en0: [v4('192.168.4.60')] }) });
    expect(r).toEqual({ tailscale: [], lan: ['192.168.4.60'], tailscaleHttps: [], tailscaleFunnel: [], tailscaleTcpForward: [], tailscaleServeClash: [] });
  });
  test('the Tailscale interface is not counted as a LAN address', () => {
    const r = pickReachable({ tsIps: [], wsl: false, ifaces: ifaces({ utun4: [v4('100.96.27.65')], en0: [v4('10.0.0.5')] }) });
    expect(r.lan).toEqual(['10.0.0.5']);
  });
  test('loopback, link-local and IPv6 are skipped', () => {
    const r = pickReachable({
      tsIps: [], wsl: false,
      ifaces: ifaces({ lo0: [v4('127.0.0.1', true)], en1: [v4('169.254.10.2'), { address: 'fe80::1', family: 'IPv6', internal: false }] }),
    });
    expect(r).toEqual({ tailscale: [], lan: [], tailscaleHttps: [], tailscaleFunnel: [], tailscaleTcpForward: [], tailscaleServeClash: [] });
  });
  test('192.168 comes before 10, which comes before the 172.16 range that Docker uses', () => {
    const r = pickReachable({
      tsIps: [], wsl: false,
      ifaces: ifaces({ docker0: [v4('172.17.0.1')], en2: [v4('10.1.1.4')], en0: [v4('192.168.4.60')] }),
    });
    expect(r.lan).toEqual(['192.168.4.60', '10.1.1.4', '172.17.0.1']);
  });
  test('node may report family as the number 4', () => {
    expect(pickReachable({ tsIps: [], wsl: false, ifaces: ifaces({ en0: [{ address: '192.168.4.60', family: 4, internal: false }] }) }).lan).toEqual(['192.168.4.60']);
  });
  test('on WSL a Tailscale IP that lives on the Windows host is not offered: nothing forwards the port to it', () => {
    const r = pickReachable({ tsIps: ['100.96.27.65'], wsl: true, ifaces: ifaces({ eth0: [v4('172.20.5.2')] }) });
    expect(r).toEqual({ tailscale: [], lan: [], tailscaleHttps: [], tailscaleFunnel: [], tailscaleTcpForward: [], tailscaleServeClash: [] });
  });
  test('on WSL with tailscaled inside WSL, its own Tailscale IP is offered; the VM address still is not', () => {
    const r = pickReachable({ tsIps: ['100.96.27.65'], wsl: true, ifaces: ifaces({ eth0: [v4('172.20.5.2')], tailscale0: [v4('100.96.27.65')] }) });
    expect(r).toEqual({ tailscale: ['100.96.27.65'], lan: [], tailscaleHttps: [], tailscaleFunnel: [], tailscaleTcpForward: [], tailscaleServeClash: [] });
  });
  test('serve origins: tailnet-only ones in tailscaleHttps, Funnel ones apart, and only while Tailscale is up here', () => {
    const serve = [{ origin: 'https://mini.tail1a2b.ts.net', funnel: false }, { origin: 'https://mini.tail1a2b.ts.net:8443', funnel: true }];
    const up = pickReachable({ tsIps: ['100.96.27.65'], wsl: false, serve, ifaces: ifaces({ utun4: [v4('100.96.27.65')], en0: [v4('192.168.4.60')] }) });
    expect(up).toEqual({ tailscale: ['100.96.27.65'], lan: ['192.168.4.60'], tailscaleHttps: ['https://mini.tail1a2b.ts.net'], tailscaleFunnel: ['https://mini.tail1a2b.ts.net:8443'], tailscaleTcpForward: [], tailscaleServeClash: [] });
    const down = pickReachable({ tsIps: ['100.96.27.65'], wsl: false, serve, ifaces: ifaces({ en0: [v4('192.168.4.60')] }) });
    expect(down.tailscaleHttps).toEqual([]);
    expect(down.tailscaleFunnel).toEqual([]);
  });
});

describe('security review 4, A-1: serve origins that clash with the daemon port', () => {
  test('are not offered as https, and are named as a clash', () => {
    const r = pickReachable({
      tsIps: ['100.96.27.65'], wsl: false, ifaces: { utun4: [{ address: '100.96.27.65', family: 'IPv4', internal: false, netmask: '', mac: '', cidr: null }] } as never,
      serve: [{ origin: 'https://mac.t.ts.net', funnel: false }, { origin: 'https://mac.t.ts.net:3456', funnel: false, clash: true, port: 3456 }],
    });
    expect(r.tailscaleHttps).toEqual(['https://mac.t.ts.net']);
    expect(r.tailscaleServeClash).toEqual([3456]);
  });
});
