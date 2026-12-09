export interface FakeApnsRequest { path: string; headers: Record<string, string>; body: string }
export interface FakeApns {
  port: number;
  origin: string;
  requests: FakeApnsRequest[];
  respond(fn: ((r: FakeApnsRequest) => { status: number; reason?: string; delayMs?: number }) | null): void;
  close(): Promise<void>;
}
export function startFakeApns(opts?: { port?: number; onRequest?: (r: FakeApnsRequest) => void }): Promise<FakeApns>;
