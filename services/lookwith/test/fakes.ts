// Fakes for unit tests of the Durable Objects: a storage in memory (with the alarm) and a context.
// A second object made on the same context is the same object after a hibernation (memory gone, storage kept).
export function fakeStorage() {
  const map = new Map<string, unknown>();
  const puts: string[] = [];
  let alarm: number | null = null;
  const alarms: Array<number | null> = [];
  const clone = <T>(v: T): T => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
  return {
    map, puts, alarms,
    get alarm() { return alarm; },
    async get<T>(k: string): Promise<T | undefined> { return clone(map.get(k) as T | undefined); },
    async put(k: string | Record<string, unknown>, v?: unknown) {
      if (typeof k === 'string') { map.set(k, clone(v)); puts.push(k); } else for (const [a, b] of Object.entries(k)) { map.set(a, clone(b)); puts.push(a); }
    },
    async delete(k: string | string[]) { for (const x of Array.isArray(k) ? k : [k]) map.delete(x); return true; },
    async list<T>(o: { prefix?: string } = {}): Promise<Map<string, T>> {
      const out = new Map<string, T>();
      for (const [k, v] of [...map.entries()].sort()) if (!o.prefix || k.startsWith(o.prefix)) out.set(k, clone(v) as T);
      return out;
    },
    async deleteAll() { map.clear(); },
    async setAlarm(t: number) { alarm = t; alarms.push(t); },
    async getAlarm() { return alarm; },
    async deleteAlarm() { alarm = null; alarms.push(null); },
  };
}

export type FakeStorage = ReturnType<typeof fakeStorage>;

/** A WebSocket as the room sees it: an attachment, send, close. */
export function fakeSocket(att: unknown) {
  const sent: unknown[] = [];
  const closed: Array<{ code?: number; reason?: string }> = [];
  return {
    sent, closed,
    deserializeAttachment: () => att,
    serializeAttachment: () => {},
    send: (s: string) => { sent.push(JSON.parse(s)); },
    close: (code?: number, reason?: string) => { closed.push({ code, reason }); },
  };
}

export function fakeCtx(storage: FakeStorage = fakeStorage(), sockets: Array<{ tag: string; ws: unknown }> = []) {
  return {
    storage,
    sockets,
    getWebSockets: (tag?: string) => sockets.filter((s) => !tag || s.tag === tag).map((s) => s.ws),
    acceptWebSocket: (ws: unknown, tags: string[]) => { sockets.push({ tag: tags[0], ws }); },
    blockConcurrencyWhile: <T>(f: () => Promise<T>) => f(),
    waitUntil: () => {},
  };
}
