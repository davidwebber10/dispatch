// packages/core/src/os/company-login-gate.ts
// May a company-model Claude thread start NOW? (hosted boxes only)
//
// A Claude Code process with the company model's token stops before its first request while a managed
// file forces the person's own login (os/login-policy.ts): "This machine's managed settings require a
// first-party login…". The forced login is present from the container's start and the daemon lifts it
// only when the platform's answer grants a company Claude model (fail closed). After some starts that
// answer comes about a minute late, and a company thread started in that minute died with the harness's
// text, which a person cannot understand.
//
// The gate answers, for one spawn:
//   ready     no managed file forces the login now: start.
//   waiting   the login decision is not known yet (the first answers after start are still being
//             asked for, os-provider.ts startBootRefresh): do not start; wait for the decision.
//   refused   the decision is known and the company model cannot run here: fail with the reason,
//             in Dispatch's own words.
// The daemon sets the gate on a hosted box only (daemon/build.ts). With no gate (a local install), and
// for every thread that does not run on the company model, nothing waits and nothing changes.
import { PLATFORM_NAME } from './platform-name.js';
import { claudeSubscriptionAllowed, isGrantedCompanyClaude, type ModelAccess } from './company-model.js';

export type CompanyLoginDecision =
  | { state: 'ready' }
  | { state: 'waiting' }
  | { state: 'refused'; reason: string };

export interface CompanyLoginGate {
  /** The decision now. */
  decision(): CompanyLoginDecision;
  /** Called when the decision may have changed. Returns an unsubscribe. */
  onChange(fn: () => void): () => void;
  /** Show a thread as starting while it waits (its status line). Best effort. */
  markStarting?(terminalId: string): void;
  /** Show a thread whose start failed. Best effort. */
  markFailed?(terminalId: string): void;
}

/** The longest a company-model thread waits for the login decision before it fails. */
export const COMPANY_LOGIN_WAIT_MS = 90_000;

/** The sentence of a company thread that could not start because the decision did not come. */
export const COMPANY_NOT_READY = 'Company tools and the company model are not ready yet. Try again in a minute.';

/** The activity a waiting thread shows. */
export const COMPANY_STARTING_ACTIVITY = 'Starting…';

let gate: CompanyLoginGate | null = null;
export function setCompanyLoginGate(g: CompanyLoginGate | null): void { gate = g; }
export function companyLoginGate(): CompanyLoginGate | null { return gate; }

/**
 * Why a company Claude thread cannot run, from the platform's last answer, in plain words. `problem`:
 * the daemon could not change the login file (not root). `answered`: the platform answered at least once.
 */
export function companyRefusalReason(access: ModelAccess | null, answered: boolean, problem: string | null): string {
  if (problem) return `This workspace cannot switch to the company model: its Claude login policy could not be changed. Ask your administrator.`;
  if (!answered || !access) return COMPANY_NOT_READY;
  if (claudeSubscriptionAllowed(access)) return 'You use your own Claude login in this workspace, so the company model is off here. Start the thread with your own Claude login instead.';
  if (!access.models.some((m) => isGrantedCompanyClaude(access, m))) return `${PLATFORM_NAME} does not give you a company Claude model right now. Pick another model, or ask your administrator.`;
  return 'This workspace requires a personal Claude login, so it cannot run the company model. Ask your administrator.';
}

/**
 * Wait until the gate is no longer `waiting`, at most `timeoutMs`. The wait that runs out is `refused`
 * with COMPANY_NOT_READY. `timers`: tests.
 */
export function waitForCompanyLogin(
  g: CompanyLoginGate,
  timeoutMs: number = COMPANY_LOGIN_WAIT_MS,
  timers: { set: typeof setTimeout; clear: typeof clearTimeout } = { set: setTimeout, clear: clearTimeout },
): { promise: Promise<CompanyLoginDecision>; cancel: () => void } {
  let done = false;
  let off: () => void = () => {};
  let timer: ReturnType<typeof setTimeout> | null = null;
  let resolve!: (d: CompanyLoginDecision) => void;
  const promise = new Promise<CompanyLoginDecision>((r) => { resolve = r; });
  const finish = (d: CompanyLoginDecision) => {
    if (done) return;
    done = true;
    off();
    if (timer) timers.clear(timer);
    resolve(d);
  };
  const check = () => {
    let d: CompanyLoginDecision;
    try { d = g.decision(); } catch { d = { state: 'waiting' }; }
    if (d.state !== 'waiting') finish(d);
  };
  off = g.onChange(check);
  timer = timers.set(() => finish({ state: 'refused', reason: COMPANY_NOT_READY }), timeoutMs);
  (timer as { unref?: () => void }).unref?.();
  check();
  return { promise, cancel: () => finish({ state: 'refused', reason: COMPANY_NOT_READY }) };
}
