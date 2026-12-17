/**
 * "Always allow" for a server's question (structured/elicitation.ts): Dispatch's own rule, never a
 * server's "always" value, so the person can take it back in Settings.
 *
 * A rule is one server and one tool (owner decision 2026-12-17). A question whose tool Dispatch cannot
 * tell (tool null) gets a rule for that server's questions that name no tool, and only those. A rule
 * never covers another server, a form, or a question in a thread whose policy refuses the call.
 * Kept in app_state as one JSON value.
 */
import { randomUUID } from 'node:crypto';

export interface QuestionRule {
  id: string;
  server: string;
  tool: string | null;
  createdAt: number;
  uses: number;
  lastUsedAt?: number;
}

export class QuestionRules {
  private rules: QuestionRule[];

  constructor(private readonly load: () => string | null, private readonly save: (value: string) => void) {
    this.rules = parse(load());
  }

  list(): QuestionRule[] { return this.rules.map((r) => ({ ...r })); }

  /** The rule for this server and tool, or null. Exact names: a null tool matches only a null-tool rule. */
  match(server: string, tool: string | null): QuestionRule | null {
    return this.rules.find((r) => r.server === server && r.tool === tool) ?? null;
  }

  /** Count one answer the rule gave. */
  used(id: string, now = Date.now()): void {
    const r = this.rules.find((x) => x.id === id);
    if (!r) return;
    r.uses += 1;
    r.lastUsedAt = now;
    this.persist();
  }

  add(server: string, tool: string | null, now = Date.now()): QuestionRule {
    const had = this.match(server, tool);
    if (had) return { ...had };
    const rule: QuestionRule = { id: randomUUID(), server, tool, createdAt: now, uses: 0 };
    this.rules.push(rule);
    this.persist();
    return { ...rule };
  }

  remove(id: string): boolean {
    const n = this.rules.length;
    this.rules = this.rules.filter((r) => r.id !== id);
    if (this.rules.length === n) return false;
    this.persist();
    return true;
  }

  private persist(): void { this.save(JSON.stringify(this.rules)); }
}

function parse(raw: string | null): QuestionRule[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw);
    if (!Array.isArray(v)) return [];
    return v.filter((r) => r && typeof r.id === 'string' && typeof r.server === 'string' && (r.tool === null || typeof r.tool === 'string'))
      .map((r) => ({ id: r.id, server: r.server, tool: r.tool, createdAt: Number(r.createdAt) || 0, uses: Number(r.uses) || 0, ...(r.lastUsedAt ? { lastUsedAt: Number(r.lastUsedAt) } : {}) }));
  } catch { return []; }
}

let current: QuestionRules | null = null;
/** The daemon's rules (daemon/build.ts). Null in a test that sets none: no rule ever matches. */
export function questionRules(): QuestionRules | null { return current; }
export function setQuestionRules(rules: QuestionRules | null): void { current = rules; }
