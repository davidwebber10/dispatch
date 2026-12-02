// CLI bytes are not React state: the socket pushes them here and the terminal reads them. A terminal
// that mounts late replays the snapshot and the chunks after it.

export type CliEvent = { type: 'reset'; data: Uint8Array } | { type: 'data'; data: Uint8Array };

export function b64ToBytes(b64: string): Uint8Array {
  try {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch { return new Uint8Array(0); }
}

const MAX_CHUNKS = 5000;

export class CliFeed {
  private snapshot: Uint8Array | null = null;
  private chunks: Uint8Array[] = [];
  private listener: ((e: CliEvent) => void) | null = null;

  reset(b64: string) {
    this.snapshot = b64ToBytes(b64);
    this.chunks = [];
    this.listener?.({ type: 'reset', data: this.snapshot });
  }

  push(b64: string) {
    const data = b64ToBytes(b64);
    if (!data.length) return;
    this.chunks.push(data);
    if (this.chunks.length > MAX_CHUNKS) this.chunks.splice(0, this.chunks.length - MAX_CHUNKS);
    this.listener?.({ type: 'data', data });
  }

  /** Listen; the current content is replayed at once. Returns the unsubscribe. */
  subscribe(fn: (e: CliEvent) => void): () => void {
    this.listener = fn;
    fn({ type: 'reset', data: this.snapshot ?? new Uint8Array(0) });
    for (const c of this.chunks) fn({ type: 'data', data: c });
    return () => { if (this.listener === fn) this.listener = null; };
  }
}
